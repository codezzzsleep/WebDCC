/** Preserve the selection and focus when older or HTTP browsers need copy. */
export async function copyText(text: string): Promise<boolean> {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* Try the user-gesture fallback. */ }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const selection = window.getSelection(), ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : [];
  const inputSelection = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? { start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection } : undefined;
  const field = document.createElement('textarea'); field.value = text; field.readOnly = true;
  field.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
  document.body.append(field);
  try { field.focus({ preventScroll: true }); field.select(); field.setSelectionRange(0, text.length); return document.execCommand('copy'); }
  catch { return false; }
  finally {
    field.remove(); active?.focus({ preventScroll: true });
    if (inputSelection && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && inputSelection.start !== null && inputSelection.end !== null) {
      try { active.setSelectionRange(inputSelection.start, inputSelection.end, inputSelection.direction ?? undefined); } catch { /* Non-text inputs have no selection. */ }
    } else if (selection) { selection.removeAllRanges(); for (const range of ranges) selection.addRange(range); }
  }
}
