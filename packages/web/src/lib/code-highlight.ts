export type CodeHighlighter = {
  codeToHtml: (code: string, options: { lang: string; theme: string }) => string;
};

/** Shiki resolves this built-in language without loading any grammar. */
export const PLAINTEXT_LANGUAGE = 'text';

/**
 * Highlight with the requested language and fall back to plain text when the
 * highlighter does not know it, so an unsupported language tag still renders
 * as a code block instead of dropping back to raw text with a warning.
 */
export function highlightCode(highlighter: CodeHighlighter, code: string, language: string, theme: string): string {
  try {
    return highlighter.codeToHtml(code, { lang: language, theme });
  } catch {
    return highlighter.codeToHtml(code, { lang: PLAINTEXT_LANGUAGE, theme });
  }
}
