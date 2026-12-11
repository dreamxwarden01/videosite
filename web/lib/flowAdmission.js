'use strict';
// Match the existing RP flow-start limits. Identities stay in process memory;
// the global cap remains effective even when caller addresses are spoofed.
class FlowAdmission {
    constructor() { this.callers = new Map(); this.global = { until: 0, count: 0 }; this.last = -Infinity; }
    allow(caller, now) {
        if (!Number.isFinite(now) || now < 0 || now < this.last) return false;
        this.last = now;
        if (this.global.until <= now) {
            this.global = { until: now + 60000, count: 0 };
            for (const [key, value] of this.callers) if (value.until <= now) this.callers.delete(key);
        }
        if (this.global.count >= 600) return false;
        const key = typeof caller === 'string' && caller.length > 0 && caller.length <= 128 ? caller : 'unavailable';
        let entry = this.callers.get(key);
        if (!entry || entry.until <= now) {
            if (!entry && this.callers.size >= 4096) return false;
            entry = { until: now + 60000, count: 0 }; this.callers.set(key, entry);
        }
        if (entry.count >= 30) return false;
        entry.count++; this.global.count++; return true;
    }
}
function createAdmittedFlowCreator(save, now = () => performance.now()) {
    const admission = new FlowAdmission();
    return async (input, caller) => admission.allow(caller, now()) ? save(input) : null;
}
module.exports = { FlowAdmission, createAdmittedFlowCreator };
