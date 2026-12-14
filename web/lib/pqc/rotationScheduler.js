import { stateIoFaulted, isStateIoFault } from './stateFile.js';
import { requirePqc } from './errors.js';
/** Start only once the service listener is available. It resumes already
 * prepared work but cannot generate a key: only the explicit start API can. */
export function createRotationScheduler(runtime, intervalMs = 5_000) {
    requirePqc(Number.isSafeInteger(intervalMs) && intervalMs >= 5_000 && intervalMs <= 60_000, 'rotation_cadence_invalid');
    let started = false, stopping = false, operatorRequired = false, timer, active;
    const schedule = () => {
        if (stateIoFaulted() || runtime.operatorRequired?.()) {
            operatorRequired = true;
            stopping = true;
        }
        if (stopping)
            return;
        timer = setTimeout(() => {
            timer = undefined;
            active = (async () => {
                try {
                    const status = await runtime.advanceRotation();
                    if (!stopping && (!status || status.phase === 'complete'))
                        await runtime.maintainDirectory?.();
                }
                catch (error) {
                    if (isStateIoFault(error) || stateIoFaulted() || runtime.operatorRequired?.()) {
                        operatorRequired = true;
                        stopping = true;
                    }
                    // Busy/CAS/network uncertainty preserves the existing bounded retry.
                    // A reported storage fault instead needs external operator admission.
                }
            })();
            void active.finally(() => { active = undefined; schedule(); });
        }, intervalMs);
        timer.unref();
    };
    return Object.freeze({
        status() { return { operatorRequired: operatorRequired || stateIoFaulted() || !!runtime.operatorRequired?.(), error: operatorRequired || stateIoFaulted() || runtime.operatorRequired?.() ? 'state_io_fault' : null }; },
        start() { requirePqc(!started && !stopping, 'rotation_scheduler_started'); started = true; schedule(); },
        quiesce() { stopping = true; if (timer)
            clearTimeout(timer); timer = undefined; },
        async settle() { stopping = true; if (timer)
            clearTimeout(timer); timer = undefined; await active; },
    });
}
