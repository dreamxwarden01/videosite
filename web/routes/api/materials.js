const express = require('express');
const router = express.Router();
const { requireAuth } = require('../../middleware/auth');
const { checkPermission } = require('../../middleware/permissions');
const { getPool, idBuf } = require('../../config/database');
const {
    getPresignedDownloadUrl,
    getMaterialsByCourse,
    getMaterialById,
    updateMaterial,
    deleteMaterial,
    getCoursesWithMaterialCount,
} = require('../../services/materialService');
const { heartbeat } = require('../../services/uploadSessionService');
const courseCache = require('../../services/cache/courseCache');

// Inline enrollment check helper
async function checkEnrollment(user, courseId) {
    if (user.permissions.allCourseAccess) return true;
    const pool = getPool();
    const [rows] = await pool.execute(
        'SELECT 1 FROM enrollments WHERE user_id = ? AND course_id = ?',
        [idBuf(user.user_id), courseId]
    );
    return rows.length > 0;
}

// ── 1. GET /materials/courses — course list with material counts ──
router.get('/materials/courses', requireAuth, checkPermission('accessAttachments'), async (req, res) => {
    try {
        const user = res.locals.user;
        const courses = await getCoursesWithMaterialCount(user.user_id, user.permissions.allCourseAccess);
        res.json({ courses });
    } catch (err) {
        console.error('Materials course list error:', err);
        res.status(500).json({ error: 'Failed to load courses.' });
    }
});

// ── 2. GET /materials/courses/:courseId — list materials for a course ──
router.get('/materials/courses/:courseId', requireAuth, async (req, res) => {
    try {
        const user = res.locals.user;
        const courseId = parseInt(req.params.courseId);

        if (!await checkEnrollment(user, courseId)) {
            return res.status(403).json({ error: 'You are not enrolled in this course.', code: 'COURSE_FORBIDDEN' });
        }

        const course = await courseCache.getCourseMeta(courseId);
        if (!course || course.is_active !== 1) return res.status(404).json({ error: 'Course not found.', code: 'COURSE_NOT_FOUND' });

        const materials = await getMaterialsByCourse(courseId);
        res.json({
            courseCode: course.course_code,
            courseName: course.course_name,
            moduleLabel: course.module_label,
            materials: materials.map(m => ({
                material_id: m.material_id,
                filename: m.filename,
                file_size: m.file_size,
                content_type: m.content_type,
                module_number: m.module_number,
                uploaded_by: m.uploaded_by,
                created_at: m.created_at,
                batch_id: m.batch_id,
                item_index: m.item_index,
            })),
        });
    } catch (err) {
        console.error('Materials list error:', err);
        res.status(500).json({ error: 'Failed to load materials.' });
    }
});

// Batch/item state is independent of a physical upload attempt. Every mutation
// checks the current owner, course and enrollment again inside its transaction.
const attachments = require('../../services/attachmentUploadService');
const uploadAuth = [requireAuth, checkPermission('uploadAttachments')];
const endpoint = handler => async (req,res) => {
    try {
        const result = await handler(req,res.locals.user);
        res.status(result.state === 'completing' ? 202 : 200).json(result);
    } catch (error) {
        const status = Number.isInteger(error.status) ? error.status : 503;
        // Never log presigned URLs, object credentials or provider response bodies.
        console.error('Attachment request failed:', {code:error.code || 'ATTACHMENT_UNAVAILABLE',status});
        res.status(status).json({error:status >= 500 ? 'Upload service is temporarily unavailable. Please retry.' : error.message,code:error.code || 'ATTACHMENT_UNAVAILABLE',...(Number.isInteger(error.itemIndex)?{itemIndex:error.itemIndex}:{})});
    }
};
router.post('/materials/courses/:courseId/batches', ...uploadAuth, endpoint((req,user)=>attachments.reserveBatch(req.params.courseId,user,req.body)));
router.get('/materials/batches/:batchId', ...uploadAuth, endpoint((req,user)=>attachments.getBatch(req.params.batchId,user)));
router.post('/materials/batches/:batchId/items/:itemIndex/start', ...uploadAuth, endpoint((req,user)=>attachments.startItem(req.params.batchId,Number(req.params.itemIndex),user,req.body)));
router.post('/materials/batches/:batchId/cancel', ...uploadAuth, endpoint((req,user)=>attachments.cancelBatch(req.params.batchId,user,req.body)));
router.get('/materials/uploads/:uploadId', ...uploadAuth, endpoint((req,user)=>attachments.getUpload(req.params.uploadId,user)));
// Older open tabs keep using these per-object endpoints. New init is internally
// a one-item batch; old sessions are finalized through the same receipt arbiter.
router.post('/materials/courses/:courseId/upload', ...uploadAuth, endpoint((req,user)=>attachments.legacyStart(req.params.courseId,user,req.body)));
router.post('/materials/:uploadId/complete', ...uploadAuth, endpoint((req,user)=>attachments.completeUpload(req.params.uploadId,user,req.body?.module_number)));
router.post('/materials/:uploadId/abort', ...uploadAuth, endpoint((req,user)=>attachments.abortUpload(req.params.uploadId,user)));
router.post('/materials/:uploadId/heartbeat', ...uploadAuth, async(req,res)=>{
    try {
        const state=await attachments.getUpload(req.params.uploadId,res.locals.user);
        if(!['active','completing'].includes(state.state))return res.status(404).json({error:'Session ended.',state:state.state,code:state.state==='aborted'?'UPLOAD_ABORTED':'UPLOAD_COMPLETED'});
        if(!await heartbeat(req.params.uploadId,res.locals.user.user_id,'attachment')) {
            const current=await attachments.getUpload(req.params.uploadId,res.locals.user);
            if(['aborted','completed'].includes(current.state))return res.status(404).json({error:'Session ended.',state:current.state,code:current.state==='aborted'?'UPLOAD_ABORTED':'UPLOAD_COMPLETED'});
            return res.status(503).json({error:'Unable to confirm upload.',code:'HEARTBEAT_UNAVAILABLE'});
        }
        res.status(204).end();
    }catch(error){res.status(error.status || 503).json({error:'Unable to confirm upload.',code:error.code || 'HEARTBEAT_UNAVAILABLE'});}
});

// ── 7. Presigned material URL — /view opens inline (browser), /download is an
//    attachment. Enrollment-scoped on top of accessAttachments. ──
async function sendMaterialUrl(req, res, inline) {
    try {
        const user = res.locals.user;
        const materialId = parseInt(req.params.materialId);

        const material = await getMaterialById(materialId);
        if (!material) {
            return res.status(404).json({ error: 'Material not found.' });
        }

        if (!await checkEnrollment(user, material.course_id)) {
            return res.status(403).json({ error: 'You are not enrolled in this course.', code: 'COURSE_FORBIDDEN' });
        }

        const downloadUrl = await getPresignedDownloadUrl(material.object_key, material.filename, { inline });
        res.json({ downloadUrl });
    } catch (err) {
        console.error('Material URL error:', err);
        res.status(500).json({ error: 'Failed to generate file URL.' });
    }
}
router.get('/materials/:materialId/view', requireAuth, checkPermission('accessAttachments'), (req, res) => sendMaterialUrl(req, res, true));
router.get('/materials/:materialId/download', requireAuth, checkPermission('accessAttachments'), (req, res) => sendMaterialUrl(req, res, req.query.mode === 'view'));

// ── 8. PUT /materials/:materialId — edit filename/module_number ──
router.put('/materials/:materialId', requireAuth, checkPermission('uploadAttachments'), async (req, res) => {
    try {
        const user = res.locals.user;
        const materialId = parseInt(req.params.materialId);
        const { filename, module_number } = req.body;

        const material = await getMaterialById(materialId);
        if (!material) {
            return res.status(404).json({ error: 'Material not found.' });
        }

        // The permission alone is not enough: it is global, while a course-scoped
        // admin is bounded by enrollment. Without this, any holder of
        // uploadAttachments could rename a material in any course by its id.
        if (!await checkEnrollment(user, material.course_id)) {
            return res.status(403).json({ error: 'You are not enrolled in this course.', code: 'COURSE_FORBIDDEN' });
        }

        if (filename !== undefined) {
            if (!filename || filename.length > 255) {
                return res.status(400).json({ error: 'Filename must be 1-255 characters.' });
            }
            if (/[/\\]/.test(filename)) {
                return res.status(400).json({ error: 'Filename cannot contain path separators.' });
            }
        }
        if (module_number !== undefined && !module_number) {
            return res.status(400).json({ error: 'Week is required.' });
        }

        await updateMaterial(materialId, { filename, module_number });
        res.status(204).end();
    } catch (err) {
        console.error('Material update error:', err);
        res.status(500).json({ error: 'Failed to update material.' });
    }
});

// ── 9. DELETE /materials/:materialId — delete material + R2 object ──
router.delete('/materials/:materialId', requireAuth, checkPermission('deleteAttachments'), async (req, res) => {
    try {
        const user = res.locals.user;
        const materialId = parseInt(req.params.materialId);

        // Resolve the material BEFORE deleting: deleteAttachments is a global
        // permission, but a course-scoped admin is bounded by enrollment.
        // Without this, any holder could delete a material in any course by id.
        const material = await getMaterialById(materialId);
        if (!material) {
            return res.status(404).json({ error: 'Material not found.' });
        }
        if (!await checkEnrollment(user, material.course_id)) {
            return res.status(403).json({ error: 'You are not enrolled in this course.', code: 'COURSE_FORBIDDEN' });
        }

        const objectKey = await deleteMaterial(materialId);
        if (!objectKey) {
            return res.status(404).json({ error: 'Material not found.' });
        }

        res.status(204).end();
    } catch (err) {
        console.error('Material delete error:', err);
        res.status(500).json({ error: 'Failed to delete material.' });
    }
});

module.exports = router;
