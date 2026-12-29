#!/usr/bin/env node
const help = '用法  coopani-mail\n使用 Node.js 24 或更高版本。每端单独运行一次，只在本机打开一次性链接，15 分钟后自动退出。按 Ctrl+C 可随时关闭。';
if (process.argv.length !== 2) {
  console.log(help);
  if (process.argv.length !== 3 || !['--help', '-h'].includes(process.argv[2])) process.exitCode = 1;
} else if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error(help);
  process.exitCode = 1;
} else {
  try {
    const { startViewer } = await import('./viewer.mjs');
    const viewer = await startViewer();
    console.log('请在自己的本机浏览器打开，勿分享链接或密钥。15 分钟后自动退出，按 Ctrl+C 可提前关闭。');
    console.log(viewer.url);
  } catch {
    console.error('无法打开本机专箱。请检查 Node.js 版本和本机回环权限。');
    process.exitCode = 1;
  }
}
