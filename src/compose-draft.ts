export type ComposeDraft = {
  from: string;
  to: string;
  subject: string;
  attachmentPaths: string;
  body: string;
};

/** Ignore the automatic sender, but keep one the user entered. */
export function hasDraftContent(draft: ComposeDraft, defaultFrom: string): boolean {
  if (draft.from.trim() && draft.from.trim() !== defaultFrom.trim()) return true;
  return [draft.to, draft.subject, draft.attachmentPaths, draft.body].some(
    (value) => value.trim() !== "",
  );
}

export function sameDraft(
  left: ComposeDraft | null,
  right: ComposeDraft,
): boolean {
  return (
    left !== null &&
    left.from === right.from &&
    left.to === right.to &&
    left.subject === right.subject &&
    left.attachmentPaths === right.attachmentPaths &&
    left.body === right.body
  );
}
