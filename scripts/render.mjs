// Renders the site from templates/ + content.json + cms.json with Orbit's own renderer, the way
// Orbit's Save/Publish does (orbit/lib/cms-site-render.ts renderSiteFiles): the same language
// passes, shared globals (footer), system vars (site id, Turnstile, TalkMerlin chat) and domain,
// so a full render matches the pages Orbit publishes (git diff stays empty).
//
// Dev-only tool for this machine; CF Pages never runs it. Needs Node >= 22.15 and the Orbit repo,
// found by walking up to the folder that holds LVerbeeck/orbit (ORBIT_DIR overrides it). The
// renderer is Orbit's lib at origin/main (ORBIT_REF overrides it), copied out with git archive,
// never the checkout's own files: that checkout can sit far behind what Orbit runs.
//
// Usage: node scripts/render.mjs

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The Domain field of the site in Orbit: og:url, JSON-LD and the TrackTrendy loader derive from it.
const SITE_DOMAIN = 'tracktrendy.com';
// sitemap.xml, robots.txt, feed.xml and llms.txt (unless site/llms.txt exists), as Orbit's save writes
// them; false for a site flagged seoFilesDisabled in Orbit, whose files are hand-written.
const SEO_FILES = true;

// Orbit's server runs in UTC: a date without a zone ("31 August 2026" in a feed) parses as it does there.
process.env.TZ = 'UTC';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function findOrbit() {
  if (process.env.ORBIT_DIR) return resolve(process.env.ORBIT_DIR);
  for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
    const orbit = join(dir, 'LVerbeeck', 'orbit');
    if (existsSync(join(orbit, 'lib', 'cms-render.ts'))) return orbit;
  }
  throw new Error(`Orbit repo not found above ${root}: set ORBIT_DIR`);
}
const orbit = findOrbit();

// Orbit's lib (and its vendored packages) at ORBIT_REF, unpacked once per commit into a cache
// folder outside the Orbit repo, so nothing in that repo is touched.
const git = (...args) => execFileSync('git', ['-C', orbit, ...args], { maxBuffer: 1 << 28 });
const ref = process.env.ORBIT_REF || 'origin/main';
const sha = git('rev-parse', '--verify', `${ref}^{commit}`).toString().trim();
const orbitPkg = JSON.parse(git('show', `${sha}:package.json`));
const cache = join(tmpdir(), 'orbit-render', sha);
if (!existsSync(cache)) {
  const tmp = `${cache}.${process.pid}`;
  mkdirSync(tmp, { recursive: true });
  execFileSync('tar', ['-x', '-C', tmp], { input: git('archive', sha, 'lib') });
  for (const [name, spec] of Object.entries(orbitPkg.dependencies ?? {})) {
    if (!/^file:.+\.tgz$/.test(spec)) continue;
    const dir = join(tmp, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    execFileSync('tar', ['-xz', '--strip-components=1', '-C', dir], { input: git('show', `${sha}:${spec.slice(5)}`) });
  }
  writeFileSync(join(tmp, 'package.json'), '{ "type": "module" }\n');
  try {
    renameSync(tmp, cache);
  } catch {
    rmSync(tmp, { recursive: true, force: true }); // another render unpacked it first
  }
}
console.log(`Orbit ${orbitPkg.version} (${sha.slice(0, 8)}, ${ref})`);

// Orbit's lib imports its own files without an extension ('./consent-banner'), which Next.js
// resolves and plain Node does not: retry those as .ts, then as a folder's index.ts.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (err?.code !== 'ERR_MODULE_NOT_FOUND' || !/^\.\.?\//.test(specifier)) throw err;
      for (const ext of ['.ts', '/index.ts']) {
        try {
          return nextResolve(specifier + ext, context);
        } catch {}
      }
      throw err;
    }
  },
});

const orbitLib = (file) => import(pathToFileURL(join(cache, 'lib', file)).href);
const { renderPage, renderCollectionItemPage, preparePageRenders, prepareItemRenders } = await orbitLib('cms-render.ts');
// Owner approvals (newer Orbit): entries waiting for review render as if deleted.
const review = existsSync(join(cache, 'lib', 'cms-review.ts')) ? await orbitLib('cms-review.ts') : null;
// Block pages (newer Orbit): the site's own section types with their HTML, for the item pages.
const blockPages = existsSync(join(cache, 'lib', 'cms-block-pages.ts')) ? await orbitLib('cms-block-pages.ts') : null;

const readJson = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
const schema = readJson('cms.json');
let content = readJson('content.json');
let collections = content.collections;
if (review) {
  content = review.withoutReview(content);
  collections = review.liveCollections(collections);
}

// A missing template renders nothing, as in Orbit (getFileContent answers null).
function readTemplate(file) {
  const path = file && join(root, file);
  return path && existsSync(path) ? readFileSync(path, 'utf8') : null;
}

let sections;
if (blockPages) {
  const loaded = await blockPages.blockPageSections(schema, schema.content_types ?? [], async (file) => readTemplate(file));
  if (!loaded.ok) throw new Error(loaded.error);
  sections = loaded.sections;
}

// Every file a publish writes, as { output, template, render(template) }.
const jobs = [];
for (const pageSchema of schema.pages) {
  const passes = preparePageRenders(schema, content, pageSchema, collections, SITE_DOMAIN);
  if (!passes.length) console.error(`! no content for page ${pageSchema.id}`);
  for (const pass of passes) {
    jobs.push({
      output: pass.pageSchema.output,
      template: pass.pageSchema.template,
      render: (template) => renderPage(
        template,
        pass.page,
        pass.pageSchema,
        content.typography,
        systemVars,
        SITE_DOMAIN,
        pass.collections,
        schema.content_types,
        undefined, // storeConfig
        schema.site?.name,
        pass.extras,
      ),
    });
  }
}
for (const ct of schema.content_types ?? []) {
  for (const entry of collections?.[ct.id] ?? []) {
    for (const pass of prepareItemRenders(schema, content, ct, entry, collections, SITE_DOMAIN)) {
      jobs.push({
        output: pass.contentType.item_output.replace('{{slug}}', pass.entry.slug),
        template: pass.contentType.item_template,
        render: (template) => renderCollectionItemPage(
          template,
          pass.entry,
          pass.contentType,
          content.typography,
          systemVars,
          SITE_DOMAIN,
          undefined, // storeConfig
          pass.collections,
          schema.content_types,
          schema.site?.name,
          pass.extras,
          pass.lang ?? schema.site?.lang,
          sections,
        ),
      });
    }
  }
}

// The system vars Orbit's publish adds from the site record: the site id, the Turnstile site key
// and the TalkMerlin chat key. Public (every page prints them), but they live in Orbit's database,
// not in content.json, so they are read back from the pages Orbit published: the text a template
// has right before each {{system.*}} token is found in the published page, and the value runs to
// the character that follows the token. The TalkMerlin key sits in the loader Orbit adds itself.
const systemVars = { siteId: '', turnstileSiteKey: '', talkmerlinKey: '' };
for (const job of jobs) {
  const template = readTemplate(job.template);
  const path = join(root, job.output);
  if (template === null || !existsSync(path)) continue;
  const html = readFileSync(path, 'utf8');
  systemVars.talkmerlinKey ||= html.match(/setAttribute\('data-key',"([^"]+)"\)/)?.[1] ?? '';
  for (const m of template.matchAll(/\{\{system\.(\w+)\}\}/g)) {
    if (systemVars[m[1]]) continue;
    const before = template.slice(Math.max(0, m.index - 40), m.index).split(/\}\}|\n/).pop();
    const after = template[m.index + m[0].length];
    if (before.length < 4 || !after) continue;
    for (let at = html.indexOf(before); at >= 0 && !systemVars[m[1]]; at = html.indexOf(before, at + 1)) {
      const value = html.slice(at + before.length, html.indexOf(after, at + before.length));
      if (/^[\w-]{8,}$/.test(value)) systemVars[m[1]] = value;
    }
  }
}

function write(file, text) {
  const out = join(root, file);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
  console.log(`  ${file}`);
}

const rendered = [];
for (const job of jobs) {
  const template = readTemplate(job.template);
  if (template === null) continue;
  rendered.push({ path: job.output, content: job.render(template) });
  write(job.output, rendered.at(-1).content);
}

if (SEO_FILES) {
  const { buildSeoFiles } = await orbitLib('cms-seo-files.ts');
  const seoFiles = buildSeoFiles({
    schema,
    content,
    collections,
    siteDomain: SITE_DOMAIN,
    hasExistingLlmsTxt: existsSync(join(root, 'site', 'llms.txt')),
    renderedPages: rendered,
  });
  for (const file of seoFiles) write(file.path, file.content);
}

console.log('done');
