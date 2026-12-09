// node:test reporter for CI: prints each failing test as a GitHub Actions error annotation, so
// failures show on the run page (and through the API) without opening the job log.
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const escape = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const prop = (s) => escape(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

export default async function* githubAnnotations(source) {
  for await (const event of source) {
    if (event.type !== 'test:fail') continue;
    const { name, details, file, line } = event.data;
    const error = details?.error;
    if (error?.failureType === 'subtestsFailed') continue; // the failing subtest is reported itself
    const cause = error?.cause ?? error;
    const message = [cause?.message ?? String(cause ?? 'failed'), cause?.actual !== undefined ? `actual: ${JSON.stringify(cause.actual)}` : '', cause?.expected !== undefined ? `expected: ${JSON.stringify(cause.expected)}` : '']
      .filter(Boolean)
      .join('\n')
      .slice(0, 4000);
    let location = '';
    if (file) {
      const path = file.startsWith('file:') ? fileURLToPath(file) : file;
      location = ` file=${prop(relative(process.cwd(), path))}${line ? `,line=${line}` : ''}`;
    }
    yield `::error${location},title=${prop(`${process.platform}: ${name}`)}::${escape(message)}\n`;
  }
}
