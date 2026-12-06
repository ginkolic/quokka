// The plugins that run inside Quokka: written by us and shipped with the app (PRODUCT 7).
// This list is the only way a plugin's code gets in; nothing is ever loaded from disk.
import type { Plugin } from '@quokka/plugin-sdk';
import { feishuPlugin, type FeishuOptions } from '@quokka/plugin-feishu';
import { githubPlugin, type GithubOptions } from '@quokka/plugin-github';
import { webPlugin, type WebOptions } from '@quokka/plugin-web';

export interface BundledOptions {
  github?: GithubOptions;
  feishu?: FeishuOptions;
  web?: WebOptions;
}

export function bundledPlugins(options: BundledOptions = {}): Plugin[] {
  return [webPlugin(options.web), githubPlugin(options.github), feishuPlugin(options.feishu)];
}

/**
 * Plugins that were part of Quokka before plugins existed. An install that already has a
 * ledger keeps them on; a fresh install starts with none.
 */
export const BUILT_IN_BEFORE = ['github'];

/**
 * Bundled plugins that ship enabled out of the box. Set once when never configured, so turning one
 * off keeps it off across restarts.
 */
export const DEFAULT_ON = ['web'];
