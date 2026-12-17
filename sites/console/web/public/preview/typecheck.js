/* Draft typecheck worker (#1019). Runs the app's own tsconfig over the draft source with
 * the TypeScript compiler, so the builder sees the errors CI's `tsc -b` would report before
 * anything is pushed. Loaded only by the preview runtime, after the draft is running, and
 * only in this isolated preview origin: the compiler and the packages' .d.ts files come
 * from the same CDNs the preview already uses, and nothing about the account reaches here.
 *
 * A check that cannot finish (offline, a package that will not load, a missing tsconfig)
 * posts `skipped`, never a guess: an unknown result must not block a deploy. */
const TS_VERSION = '5.9.3';
const CDN = 'https://cdn.jsdelivr.net/npm';
const DATA = 'https://data.jsdelivr.com/v1/packages/npm';
const LIB_DIR = '/__lib__';
const MAX_ROUNDS = 16;
const MAX_ERRORS = 25;
const MAX_LINE = 360;

let tsLoaded = false;

self.onmessage = async ({ data }) => {
  if (data?.type !== 'check' || typeof data.files !== 'object') return;
  try {
    postMessage({ type: 'result', errors: await check(data.files) });
  } catch (error) {
    postMessage({ type: 'skipped', reason: String(error?.message || error).slice(0, 300) });
  }
};

async function fetchOk(url, what) {
  let response;
  try { response = await fetch(url, { credentials: 'omit' }); }
  catch { throw new Error(`Network request failed for ${what}.`); }
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Cannot load ${what} (HTTP ${response.status}).`);
  return response;
}

/** `/web/node_modules/@types/react/index.d.ts` -> { name: '@types/react', sub: '/index.d.ts' } */
function packageOf(path, nodeModules) {
  if (!path.startsWith(nodeModules)) return null;
  const parts = path.slice(nodeModules.length).split('/');
  const count = parts[0].startsWith('@') ? 2 : 1;
  if (parts.length < count || parts.slice(0, count).some((part) => !part)) return null;
  const name = parts.slice(0, count).join('/');
  return { name, sub: path.slice(nodeModules.length + name.length) };
}

function projectRoot(files) {
  return files['web/package.json'] !== undefined ? 'web/' : '';
}

function readJson(text) {
  const parsed = ts.parseConfigFileTextToJson('config.json', text);
  return parsed.error ? null : parsed.config;
}

async function check(files) {
  const root = projectRoot(files);
  const usable = (path) => typeof files[path] === 'string' && /"compilerOptions"/.test(files[path]) && (path.endsWith('.app.json') || /"include"|"files"/.test(files[path]));
  const configPath = [`${root}tsconfig.app.json`, `${root}tsconfig.json`].find(usable);
  if (!configPath) throw new Error('No tsconfig to check against.');
  if (!tsLoaded) {
    importScripts(`${CDN}/typescript@${TS_VERSION}/lib/typescript.js`);
    tsLoaded = true;
  }
  const config = readJson(files[configPath]);
  if (!config || config.extends) throw new Error('This tsconfig needs the production build.');
  let packageJson = {};
  for (const path of ['package.json', ...(root ? [`${root}package.json`] : [])]) {
    const pkg = typeof files[path] === 'string' ? readJson(files[path]) : null;
    if (pkg) packageJson = { ...packageJson, ...pkg.devDependencies, ...pkg.dependencies };
  }
  const base = `/${root}`;
  const nodeModules = `${base}node_modules/`;
  const converted = ts.convertCompilerOptionsFromJson(config.compilerOptions || {}, base.replace(/\/$/, '') || '/');
  const options = {
    ...converted.options,
    noEmit: true, incremental: false, composite: false, declaration: false, tsBuildInfoFile: undefined,
    // Same as CI: every @types package the app lists is global, unless its tsconfig chooses.
    types: converted.options.types ?? Object.keys(packageJson).filter((name) => name.startsWith('@types/')).map((name) => name.slice(7)),
  };

  const project = new Map(Object.entries(files).filter(([path]) => typeof files[path] === 'string').map(([path, text]) => [`/${path}`, text]));
  const included = (config.include ?? ['**/*']).map((entry) => `${base}${entry.replace(/^\.\//, '').replace(/\/?\*.*$/, '').replace(/\/$/, '')}`.replace(/\/$/, ''));
  const wanted = [...project.keys()].filter((path) => {
    if (!/\.(?:tsx?|mts|cts)$/.test(path) && !(options.allowJs && /\.jsx?$/.test(path))) return false;
    // Tests import the whole test toolchain (vitest, its browsers, jsdom...): too heavy to fetch for a
    // draft check. A type error in a test is left to CI, whose log the agent also gets.
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || /\/(?:__tests__|e2e|tests?)\//.test(path)) return false;
    return included.some((dir) => dir === base.replace(/\/$/, '') || path.startsWith(`${dir}/`) || path === dir) || (config.files ?? []).some((file) => path === `${base}${file.replace(/^\.\//, '')}`);
  });
  if (!wanted.length) throw new Error('No source files matched the tsconfig.');
  const rootNames = wanted;

  // Remote content: package listings and files, filled between program rounds.
  const ranges = new Map(Object.entries(packageJson));
  const packages = new Map(); // name -> { version, listing:Set } | { listing: null } when absent
  const remote = new Map(); // path -> text | null
  const needPackages = new Set();
  const needFiles = new Set();
  const sources = new Map();

  const dirs = new Set();
  for (const path of project.keys()) for (let i = path.indexOf('/', 1); i > 0; i = path.indexOf('/', i + 1)) dirs.add(path.slice(0, i));

  function remoteUrl(path) {
    if (path.startsWith(`${LIB_DIR}/`)) return `${CDN}/typescript@${TS_VERSION}/lib/${path.slice(LIB_DIR.length + 1)}`;
    const found = packageOf(path, nodeModules);
    const info = found && packages.get(found.name);
    return info?.version ? `${CDN}/${found.name}@${info.version}${found.sub}` : null;
  }
  function known(path) {
    if (project.has(path)) return true;
    if (path.startsWith(`${LIB_DIR}/`)) return remote.get(path) !== null && /^\/__lib__\/lib\.[\w.-]+\.d\.ts$/.test(path);
    const found = packageOf(path, nodeModules);
    if (!found || !found.sub) return false; // `node_modules/react.tsx` is a probe for a file, not a package
    const info = packages.get(found.name);
    if (!info) { needPackages.add(found.name); return false; }
    return !!info.listing && info.listing.has(found.sub);
  }
  function read(path) {
    if (project.has(path)) return project.get(path);
    if (remote.has(path)) return remote.get(path) ?? undefined;
    if (known(path)) needFiles.add(path);
    return undefined;
  }
  const host = {
    getSourceFile(fileName, languageVersionOrOptions) {
      const text = read(fileName);
      if (text === undefined) return undefined;
      const cached = sources.get(fileName);
      if (cached?.text === text) return cached.file;
      const file = ts.createSourceFile(fileName, text, languageVersionOrOptions, true);
      sources.set(fileName, { text, file });
      return file;
    },
    getDefaultLibFileName: (opts) => `${LIB_DIR}/${ts.getDefaultLibFileName(opts)}`,
    getDefaultLibLocation: () => LIB_DIR,
    writeFile() {},
    getCurrentDirectory: () => base.replace(/\/$/, '') || '/',
    getDirectories(path) {
      if (path === `${nodeModules}@types`) return Object.keys(packageJson).filter((name) => name.startsWith('@types/')).map((name) => name.slice(7));
      return [];
    },
    fileExists: (path) => known(path),
    readFile: (path) => read(path),
    directoryExists(requested) {
      const path = requested.replace(/\/$/, '');
      if (dirs.has(path) || path === LIB_DIR) return true;
      if (path === nodeModules.slice(0, -1) || path === `${nodeModules}@types`) return true;
      const found = packageOf(`${path}/`, nodeModules);
      if (!found) return path.startsWith(`${nodeModules}@`); // a scope directory: its packages answer for themselves
      const info = packages.get(found.name);
      if (!info) { needPackages.add(found.name); return false; }
      if (!info.listing) return false;
      const sub = `${path.slice(nodeModules.length + found.name.length)}/`;
      return sub === '/' || [...info.listing].some((file) => file.startsWith(sub));
    },
    realpath: (path) => path,
    useCaseSensitiveFileNames: () => true,
    getCanonicalFileName: (name) => name,
    getNewLine: () => '\n',
  };

  async function loadPackage(name) {
    const range = ranges.get(name) ?? 'latest';
    if (!/^[~^<>=\d.*|\w-]+$/.test(range) || /[|<>]/.test(range)) { packages.set(name, { listing: null }); return; }
    const meta = await fetchOk(`${CDN}/${name}@${encodeURIComponent(range)}/package.json`, `${name}@${range}`);
    const pkg = meta ? await meta.json() : null;
    if (!pkg || typeof pkg.version !== 'string') { packages.set(name, { listing: null }); return; }
    const listing = await fetchOk(`${DATA}/${name}@${pkg.version}?structure=flat`, `the file list of ${name}@${pkg.version}`);
    const files = listing ? (await listing.json()).files : null;
    if (!Array.isArray(files)) { packages.set(name, { listing: null }); return; }
    for (const [dependency, wanted] of Object.entries({ ...pkg.peerDependencies, ...pkg.dependencies })) if (!ranges.has(dependency)) ranges.set(dependency, wanted);
    packages.set(name, { version: pkg.version, listing: new Set(files.map((file) => file.name)) });
  }
  async function loadFile(path) {
    const url = remoteUrl(path);
    if (!url) { remote.set(path, null); return; }
    const response = await fetchOk(url, path.split('/').slice(-2).join('/'));
    remote.set(path, response ? await response.text() : null);
  }
  async function inBatches(items, load) {
    const queue = [...items];
    await Promise.all(Array.from({ length: Math.min(16, queue.length) }, async () => { for (let item = queue.shift(); item !== undefined; item = queue.shift()) await load(item); }));
  }

  for (let round = 0; round < MAX_ROUNDS; round++) {
    needPackages.clear();
    needFiles.clear();
    const program = ts.createProgram({ rootNames, options, host });
    if (!needPackages.size && !needFiles.size) return report(program, root);
    await inBatches(needPackages, loadPackage);
    await inBatches(needFiles, loadFile);
  }
  throw new Error('The typecheck needed too many package files.');
}

function report(program, root) {
  const base = `/${root}`;
  const seen = new Set();
  const lines = [];
  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    const file = diagnostic.file;
    if (!file || diagnostic.category !== ts.DiagnosticCategory.Error || !file.fileName.startsWith(base) || file.fileName.includes('/node_modules/')) continue;
    const { line, character } = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n').split('\n')[0];
    const text = `${file.fileName.slice(1)}(${line + 1},${character + 1}) TS${diagnostic.code}: ${message}`.slice(0, MAX_LINE);
    if (!seen.has(text)) { seen.add(text); lines.push(text); }
  }
  if (lines.length <= MAX_ERRORS) return lines;
  return [...lines.slice(0, MAX_ERRORS), `+${lines.length - MAX_ERRORS} more type errors`];
}
