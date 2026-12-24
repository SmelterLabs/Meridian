/**
 * Text a model wrote that is about to be posted to GitHub from the person's own account. A name after `@`
 * would ping somebody, and `/word` is how many bots take orders, so an invisible character breaks up both.
 */

/** An invisible character goes after every `@` that could begin a mention. Code is treated like any other text,
 *  because telling what GitHub will show as code from the outside goes wrong on a stray backtick, and one in a
 *  file name is enough. An address such as `user@example.com` is left whole. An `@` written as a character
 *  reference is broken up, and one after a reference (`&nbsp@name`) is not taken for an address. */
function neutralizeMentions(text: string): string {
  return text
    .replace(/&(?=#0*64\b|#x0*40\b|commat\b)/gi, "&\u200B")
    .replace(/@/g, (at, index: number) => {
      const before = /(&?)[A-Za-z0-9]+$/.exec(text.slice(Math.max(0, index - 64), index));
      return before && !before[1] ? at : `${at}\u200B`;
    });
}

/** A `/word` that stands on its own: first on its line, or after a space or a mark. A path goes on after its
 *  first word or has one before it, and stays as it is. */
function neutralizeCommands(text: string): string {
  return text.replace(/(^|[\s`"'“‘([{>*_|;,.!?~-])\/(?=[A-Za-z][\w-]*(?![\w/\\-]|\.\w))/gm, "$1/\u200B");
}

export function neutralizeGitHubText(text: string): string {
  return neutralizeCommands(neutralizeMentions(text));
}
