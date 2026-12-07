/**
 * 用 tsgo-backed 的 TypeScript 兼容层运行 vue-tsc。
 *
 * 背景：项目的 `typescript` 是 7.x（tsgo 原生引擎），但 vue-tsc 基于经典的
 * JS Compiler API，无法直接驱动 TS7。这里不改项目的 TypeScript 版本，而是把
 * `typescript-tsgo`（typescript-native-bridge：保留经典 API 表面、检查器跑
 * tsgo 7.x）的 tsc 入口交给 vue-tsc。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const vueTsc = require('vue-tsc');
const tscPath = require.resolve('typescript-tsgo/lib/tsc.js');

vueTsc.run(tscPath);
