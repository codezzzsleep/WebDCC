import { fromMarkdown } from 'mdast-util-from-markdown';

export interface ArtifactField {
  id: string;
  label: string;
  type: 'text' | 'textarea' | 'number' | 'select' | 'checkbox';
  required?: boolean;
  options?: string[];
}

export interface ArtifactForm {
  title: string;
  description?: string;
  fields: ArtifactField[];
}

export type ArtifactValues = Record<string, string | number | boolean>;
export interface ArtifactSubmission { id: string; values: ArtifactValues; submittedAt: string }
export interface ArtifactFormState { form: ArtifactForm; submissions: ArtifactSubmission[] }

const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown, limit: number): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= limit;

export function parseArtifactForm(source: string): ArtifactForm | undefined {
  if (source.length > 64_000) return;
  let form: Record<string, unknown> | undefined;
  try { form = object(JSON.parse(source)); } catch { return; }
  if (!form || form['type'] !== 'form' || !text(form['title'], 160)) return;
  const { title, description, fields: input } = form;
  if (description !== undefined && !text(description, 12_000)) return;
  if (!Array.isArray(input) || input.length === 0 || input.length > 40) return;
  const fields: ArtifactField[] = [];
  const ids = new Set<string>();
  for (const value of input) {
    const field = object(value);
    if (!field) return;
    const { id, label, type, required, options } = field;
    if (typeof id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id) || ids.has(id) || !text(label, 4_000)) return;
    if (required !== undefined && typeof required !== 'boolean') return;
    if (type !== 'text' && type !== 'textarea' && type !== 'select' && type !== 'checkbox' && type !== 'number') return;
    if (type === 'select' && (!Array.isArray(options) || options.length < 2 || options.length > 50 || options.some(option => !text(option, 300)) || new Set(options).size !== options.length)) return;
    ids.add(id);
    fields.push({ id, label, type, ...(required === undefined ? {} : { required }), ...(type === 'select' ? { options: options as string[] } : {}) });
  }
  return { title, fields, ...(description === undefined ? {} : { description }) };
}

export function artifactFormAt(text: string, offset: number): ArtifactForm | undefined {
  const pending = [...fromMarkdown(text).children];
  for (let index = 0; index < pending.length; index++) {
    const node = pending[index]!;
    if (node.type === 'code' && node.lang === 'artifact' && node.position?.start.offset === offset) return parseArtifactForm(node.value);
    if ('children' in node) pending.push(...node.children as typeof pending);
  }
}

export function artifactValues(form: ArtifactForm, input: unknown): ArtifactValues | undefined {
  const values = object(input);
  if (values === undefined || Object.keys(values).some(id => !form.fields.some(field => field.id === id))) return;
  const entries: [string, ArtifactValues[string]][] = [];
  for (const field of form.fields) {
    const value = Object.hasOwn(values, field.id) ? values[field.id] : undefined;
    if (value === undefined || value === '') {
      if (field.required) return;
      continue;
    }
    if (field.type === 'checkbox') {
      if (typeof value !== 'boolean' || field.required && !value) return;
    } else if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
    } else if (typeof value !== 'string' || value.length > 8_000 || field.required && value.trim() === '' || field.type === 'select' && !field.options?.includes(value)) return;
    entries.push([field.id, value]);
  }
  return Object.fromEntries(entries);
}

export function formatArtifactSubmission(form: ArtifactForm, submission: ArtifactSubmission): string {
  const values = form.fields.filter(field => Object.hasOwn(submission.values, field.id))
    .map(field => `${field.label}\n${String(submission.values[field.id])}`);
  return [form.title, submission.submittedAt, ...values].join('\n\n');
}
