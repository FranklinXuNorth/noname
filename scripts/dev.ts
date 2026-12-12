import { spawn } from "node:child_process";
// --dataDir 相对 packages/fs 的工作目录，指向仓库根的 data/（游戏设置与对局存档的落盘位置）
spawn("pnpm -F @noname/fs dev --debug --dirname=../../apps/core --dataDir=../../data", { shell: true });
spawn("pnpm -F ./packages/extension/** build:watch", { shell: true });
spawn("pnpm -F noname dev --open", { shell: true });
