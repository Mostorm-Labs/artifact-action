import { build } from 'esbuild';
import { readFile, readdir, writeFile } from 'node:fs/promises';

const result = await build({
  stdin: {
    contents: "module.exports = { OSS: require('ali-oss'), yazl: require('yazl'), yauzl: require('yauzl') }",
    resolveDir: process.cwd(),
  },
  outfile: 'dist/vendor.cjs',
  bundle: true,
  // urllib's optional proxy peer is not installed by ali-oss. Never load
  // arbitrary dependencies from the calling runner's workspace.
  plugins: [
    {
      name: 'no-optional-proxy',
      setup(build) {
        build.onResolve({ filter: /^proxy-agent$/ }, () => ({ path: 'proxy-agent', namespace: 'optional' }));
        build.onLoad({ filter: /.*/, namespace: 'optional' }, () => ({
          contents: "throw new Error('URLLIB_ENABLE_PROXY is unsupported in this bundle')",
        }));
      },
    },
  ],
  platform: 'node',
  target: 'node24',
  minify: true,
  supported: { 'template-literal': false },
  legalComments: 'eof',
  metafile: true,
});

// Include licenses only for packages that are in the shipped bundle.
const folders = new Set(
  Object.keys(result.metafile.inputs)
    .map((file) => file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0])
    .filter(Boolean),
);
const licenses = [];
for (const folder of [...folders].sort()) {
  const { name, version, license } = JSON.parse(await readFile(folder + '/package.json', 'utf8'));
  const file = (await readdir(folder)).sort().find((name) => /^(licen[cs]e|copying)(\..*)?$/i.test(name));
  const text = file ? (await readFile(folder + '/' + file, 'utf8')).replace(/[ \t]*\r?\n/g, '\n').trim() : license;
  licenses.push(name + '@' + version + '\n' + text);
}
await writeFile('dist/THIRD_PARTY_NOTICES.txt', licenses.join('\n\n-----\n\n') + '\n');
