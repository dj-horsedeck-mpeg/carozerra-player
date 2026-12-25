const { getDefaultConfig } = require('expo/metro-config');
const path = require('node:path');
const fs = require('node:fs');
const { isBuiltin } = require('node:module');
const app = __dirname;
const root = path.resolve(app, '../..');
const shared = ['core', 'faceplate'].map(p => path.join(root, 'packages', p));
const config = getDefaultConfig(app);
config.watchFolders = [...shared, path.join(root, 'node_modules')];
const r = config.resolver;
r.nodeModulesPaths = [path.join(app, 'node_modules'), path.join(root, 'node_modules')];
r.unstable_enablePackageExports = true;
r.assetExts = [...new Set([...r.assetExts, 'lkd'])];
const base = r.resolveRequest;
const personal = process.env.BUILD_FLAVOR === 'personal';
r.resolveRequest = (ctx, name, platform) => {
  if (isBuiltin(name) || name.startsWith('node:') || name === '@carozerra/core/personal')
    throw new Error(`Forbidden mobile dependency: ${name}`);
  if (name === 'mobile-skin-assets')
    name = path.join(app, personal ? 'local-assets/index.ts' : 'src/skins/empty.ts');
  if (shared.some(dir => ctx.originModulePath.startsWith(dir + path.sep)) &&
      name.startsWith('.') && name.endsWith('.js')) {
    const file = path.resolve(path.dirname(ctx.originModulePath), name);
    if (!fs.existsSync(file) && fs.existsSync(file.slice(0, -3) + '.ts'))
      name = file.slice(0, -3) + '.ts';
  }
  return (base ?? ctx.resolveRequest)(ctx, name, platform);
};
module.exports = config;
