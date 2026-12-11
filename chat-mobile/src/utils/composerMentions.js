/**
 * Utilities for hydrating existing mentions into TipTap-compatible HTML when
 * opening Edit Message mode and extracting active mentions from editor HTML.
 */

function escapeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTags(html) {
  return String(html || '').replace(/<[^>]*>/g, '');
}

/**
 * Normalize backend/frontend mention objects into { userId, username, type }.
 */
export function normalizeComposerMentions(mentions = []) {
  if (!Array.isArray(mentions)) return [];
  const seen = new Set();
  const result = [];

  for (const m of mentions) {
    if (!m) continue;
    const rawId = m.userId ?? m.targetId?._id ?? m.targetId ?? m._id ?? m.id;
    const userId = rawId != null ? String(rawId) : '';
    const username = String(m.username ?? m.name ?? m.label ?? '').trim();
    const type = String(m.type || (userId === 'channel' ? 'channel' : 'user')).toLowerCase();
    if (!userId && !username) continue;
    const key = `${type}:${userId || username.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      userId: userId || username,
      username: username || userId,
      type: type === 'channel' ? 'channel' : 'user',
    });
  }

  return result;
}

function buildMentionSpan(mention, displayText) {
  const label = mention.username || displayText.replace(/^@/, '');
  const text = displayText.startsWith('@') ? displayText : `@${label}`;
  return `<span class="mention-tag" data-type="mention" data-mention-id="${escapeHtmlAttr(mention.userId)}" data-mention-type="${escapeHtmlAttr(mention.type || 'user')}" data-label="${escapeHtmlAttr(label)}">${escapeHtmlAttr(text)}</span>`;
}

/**
 * Hydrate an existing message's HTML with TipTap mention node attributes
 * (`data-type="mention"`, `data-mention-id`, `data-mention-type`, `data-label`)
 * using `mentions` metadata so existing mentions remain identifiable in Edit mode.
 */
export function hydrateEditingMentionsHtml(html, mentions = []) {
  const sourceHtml = String(html || '');
  const normalized = normalizeComposerMentions(mentions);
  if (!sourceHtml || normalized.length === 0) return sourceHtml;

  const byName = new Map();
  for (const m of normalized) {
    if (m.username) {
      byName.set(m.username.toLowerCase(), m);
    }
  }

  // 1. Enrich existing <span class="mention-tag"> / <span data-type="mention"> tags
  let result = sourceHtml.replace(/<span\b([^>]*)>([\s\S]*?)<\/span>/gi, (full, attrs, inner) => {
    const hasMentionClass = /\bclass\s*=\s*["'][^"']*\bmention(?:-tag)?\b[^"']*["']/i.test(attrs);
    const hasMentionDataType = /\bdata-type\s*=\s*["']mention["']/i.test(attrs);
    const existingId =
      attrs.match(/\bdata-mention-id\s*=\s*["']([^"']+)["']/i)?.[1] ||
      attrs.match(/\bdata-id\s*=\s*["']([^"']+)["']/i)?.[1];

    if (!hasMentionClass && !hasMentionDataType && !existingId) {
      return full;
    }

    const innerText = stripTags(inner).trim();
    const labelAttr = attrs.match(/\bdata-label\s*=\s*["']([^"']+)["']/i)?.[1];
    const nameKey = (labelAttr || innerText.replace(/^@/, '')).trim().toLowerCase();
    const matched =
      (existingId ? normalized.find((m) => m.userId === existingId) : null) ||
      byName.get(nameKey) ||
      (nameKey === 'channel' || nameKey === 'here' || nameKey === 'everyone'
        ? { userId: nameKey, username: nameKey, type: 'channel' }
        : null);

    if (!matched && !existingId) {
      return full;
    }

    const finalMention = matched || {
      userId: existingId,
      username: labelAttr || innerText.replace(/^@/, '') || existingId,
      type: attrs.match(/\bdata-mention-type\s*=\s*["']([^"']+)["']/i)?.[1] || 'user',
    };

    return buildMentionSpan(finalMention, innerText || `@${finalMention.username}`);
  });

  // 2. Convert plain-text @Name outside HTML tags when it matches a stored mention
  const sortedNames = normalized
    .filter((m) => m.username)
    .sort((a, b) => b.username.length - a.username.length);

  if (sortedNames.length > 0) {
    const namePattern = sortedNames.map((m) => escapeRegExp(m.username)).join('|');
    const plainMentionRegex = new RegExp(`(^|[\\s(>])@(${namePattern})(?=$|[\\s.,!?;:)<])`, 'gi');

    // Split by HTML tags (and skip anything inside an existing mention span)
    const parts = result.split(/(<span\b[^>]*\bdata-type\s*=\s*["']mention["'][^>]*>[\s\S]*?<\/span>|<[^>]+>)/gi);
    result = parts
      .map((part) => {
        if (!part || part.startsWith('<')) return part;
        return part.replace(plainMentionRegex, (match, prefix, matchedName) => {
          const mention = byName.get(matchedName.toLowerCase());
          if (!mention) return match;
          return `${prefix}${buildMentionSpan(mention, `@${matchedName}`)}`;
        });
      })
      .join('');
  }

  return result;
}

/**
 * Extract active mentions from the composer's current HTML so removed or replaced
 * mentions are not sent in the final payload.
 */
export function extractMentionsFromHtml(html, fallbackMentions = []) {
  const sourceHtml = String(html || '');
  if (!sourceHtml) return [];

  const normalizedFallback = normalizeComposerMentions(fallbackMentions);
  const fallbackByName = new Map(
    normalizedFallback
      .filter((m) => m.username)
      .map((m) => [m.username.toLowerCase(), m]),
  );

  const extracted = [];
  const seen = new Set();
  const spanRegex = /<span\b([^>]*)>([\s\S]*?)<\/span>/gi;
  let match;

  while ((match = spanRegex.exec(sourceHtml)) !== null) {
    const attrs = match[1];
    const innerText = stripTags(match[2]).trim();
    const idAttr =
      attrs.match(/\bdata-mention-id\s*=\s*["']([^"']+)["']/i)?.[1] ||
      attrs.match(/\bdata-id\s*=\s*["']([^"']+)["']/i)?.[1];
    const typeAttr = attrs.match(/\bdata-mention-type\s*=\s*["']([^"']+)["']/i)?.[1];
    const labelAttr = attrs.match(/\bdata-label\s*=\s*["']([^"']+)["']/i)?.[1];
    const isMentionTag =
      Boolean(idAttr) ||
      /\bdata-type\s*=\s*["']mention["']/i.test(attrs) ||
      /\bclass\s*=\s*["'][^"']*\bmention(?:-tag)?\b[^"']*["']/i.test(attrs);

    if (!isMentionTag) continue;

    const cleanName = (labelAttr || innerText.replace(/^@/, '')).trim();
    const fallback = !idAttr && cleanName ? fallbackByName.get(cleanName.toLowerCase()) : null;
    const userId = idAttr || fallback?.userId;
    if (!userId) continue;

    const type = String(typeAttr || fallback?.type || (userId === 'channel' ? 'channel' : 'user')).toLowerCase();
    const normalizedType = type === 'channel' ? 'channel' : 'user';
    const key = `${normalizedType}:${userId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    extracted.push({
      userId: String(userId),
      username: cleanName || fallback?.username || String(userId),
      type: normalizedType,
    });
  }

  // Match server behavior for plain-text @channel if not already present
  const plainText = stripTags(sourceHtml);
  if (/\b@channel\b/i.test(plainText) && !seen.has('channel:channel')) {
    extracted.push({
      userId: 'channel',
      username: 'channel',
      type: 'channel',
    });
  }

  return extracted;
}
