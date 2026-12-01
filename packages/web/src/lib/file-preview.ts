const EVENT = 'webdcc:file-preview';

export function openFilePreview(fileId: string): void {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: fileId }));
}

export function onFilePreview(open: (fileId: string) => void): () => void {
  const listener = (event: Event): void => {
    const id: unknown = (event as CustomEvent).detail;
    if (typeof id === 'string' && id.length > 0 && id.length <= 128) open(id);
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
