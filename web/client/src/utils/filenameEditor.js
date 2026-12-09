import { materialFilenameIssue } from '../../../lib/materialFilename.mjs';

// Selection offsets are DOM UTF-16 offsets, not the validation code-point count.
export function filenameStemEnd(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? dot : name.length;
}

export function finishFilenameEdit(before, draft) {
  // Empty edits cancel quietly. Preserve accepted names exactly, including spaces.
  if (!draft.trim()) return { filename: before, issue: null, changed: false };
  const issue = materialFilenameIssue(draft);
  if (issue) return { filename: before, issue, changed: false };
  return { filename: draft, issue: null, changed: draft !== before };
}
