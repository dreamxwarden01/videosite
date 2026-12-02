// Compare the data shared by the course rail and course pages. Keep object
// identities for unchanged courses even when another course is removed/added.
function coursesEqual(a, b) {
  return a.course_id === b.course_id
    && a.course_code === b.course_code
    && a.course_name === b.course_name
    && a.module_label === b.module_label
    && a.video_count === b.video_count
    && (a.last_video_at || null) === (b.last_video_at || null);
}

export function mergeCourseList(prev, next) {
  if (!Array.isArray(prev)) return next;
  const byId = new Map(prev.map(course => [course.course_id, course]));
  let changed = prev.length !== next.length;
  const merged = next.map((course, index) => {
    const old = byId.get(course.course_id);
    const row = old && coursesEqual(old, course) ? old : course;
    if (row !== prev[index]) changed = true;
    return row;
  });
  return changed ? merged : prev;
}

const inAdmin = path => path === '/admin' || path.startsWith('/admin/');

export function shouldRefreshCourseList(previousPath, path) {
  return previousPath === null
    || (path === '/' && previousPath !== '/')
    || (inAdmin(previousPath) && !inAdmin(path));
}

// No loading state during a refresh. The previous list remains usable, and only
// the newest request may update it (including after an admin edit or a 404).
export function createCourseListRefresh({ request, update }) {
  let sequence = 0;
  let active = true;
  const keepOrEmpty = prev => prev === null ? [] : prev;
  return {
    start() { active = true; },
    stop() { active = false; sequence += 1; },
    async refresh() {
      if (!active) return;
      const current = ++sequence;
      try {
        const { data, ok } = await request();
        if (!active || current !== sequence) return;
        update(prev => ok && Array.isArray(data?.courses)
          ? mergeCourseList(prev, data.courses) : keepOrEmpty(prev));
      } catch {
        if (active && current === sequence) update(keepOrEmpty);
      }
    },
  };
}
