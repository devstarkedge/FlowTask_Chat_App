/**
 * Resolves the author ID string/value from a message object.
 */
export function getMessageAuthorId(message) {
  if (!message) return null;
  const author = message.authorId;
  if (author && typeof author === 'object') {
    return author._id || author.id || message.senderSnapshot?._id || null;
  }
  return author || message.senderSnapshot?._id || null;
}

/**
 * Resolves the best available sender object for a message.
 *
 * Always prefers the populated `authorId` object (which reflects current user
 * profile data from the server/cache) over the historical `senderSnapshot`
 * (which was captured when the message was originally sent and may hold a
 * stale avatar URL). Preserves `_id` even when falling back to `senderSnapshot`.
 */
export function resolveMessageSender(message) {
  if (!message) return null;

  const author = message.authorId;
  const snapshot = message.senderSnapshot;

  if (author && typeof author === 'object') {
    const hasPopulatedFields =
      Boolean(author.name || author.displayName || author.email) ||
      Object.prototype.hasOwnProperty.call(author, 'avatar');

    if (hasPopulatedFields) {
      if (!author.name && snapshot?.name) {
        return { ...author, name: snapshot.name };
      }
      return author;
    }
  }

  const authorId =
    typeof author === 'string'
      ? author
      : author?._id || author?.id || snapshot?._id || null;

  if (snapshot && typeof snapshot === 'object') {
    return authorId && !snapshot._id ? { ...snapshot, _id: authorId } : snapshot;
  }

  return author || (authorId ? { _id: authorId } : null);
}
