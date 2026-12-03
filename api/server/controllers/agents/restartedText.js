const { ContentTypes } = require('librechat-data-provider');

/** How much of a text part's start must repeat for the next part to count as starting it over. */
const SAME_START = 40;

const textOf = (part) => (typeof part?.text === 'string' ? part.text : (part?.text?.value ?? ''));
const startOf = (part) => textOf(part).replace(/\s+/g, ' ').trim().slice(0, SAME_START);

/** A citation anchor of the grounding tool, as plain text or private-use character. */
const ANCHOR = /\[turn\d+search\d+|\\ue202turn|\ue202turn/;
const isSearch = (part) =>
  part?.type === ContentTypes.TOOL_CALL && part.tool_call?.name === 'web_grounding_enterprise';

/** Text written from search results that lost its anchors and broke off into another search,
 * after which the answer was written again. */
function brokeOffIntoSearch(parts, index) {
  if (ANCHOR.test(textOf(parts[index]))) {
    return false;
  }
  const searched = parts
    .slice(0, index)
    .some((p) => isSearch(p) && ANCHOR.test(String(p.tool_call.output ?? '')));
  const rest = parts.slice(index + 1);
  const next = rest.findIndex((p) => p?.type !== ContentTypes.THINK);
  return (
    searched &&
    isSearch(rest[next]) &&
    rest.slice(next + 1).some((p) => p?.type === ContentTypes.TEXT)
  );
}

/**
 * Gemini sometimes breaks off an answer mid-sentence (for instance after browsing a page, or
 * when copying a citation anchor) and writes it again in a new text part. Drops the broken-off
 * attempt, so the answer is saved once; thinking and tool calls between the attempts stay.
 * @param {Array<Record<string, unknown>>} parts
 */
function dropRestartedText(parts) {
  if (!Array.isArray(parts)) {
    return parts;
  }
  return parts.filter((part, index) => {
    if (part?.type !== ContentTypes.TEXT) {
      return true;
    }
    const next = parts.slice(index + 1).find((p) => p?.type !== ContentTypes.THINK);
    const restarted =
      next?.type === ContentTypes.TEXT &&
      startOf(part).length === SAME_START &&
      startOf(next) === startOf(part) &&
      textOf(next).length > textOf(part).length;
    return !(restarted || brokeOffIntoSearch(parts, index));
  });
}

module.exports = { dropRestartedText };
