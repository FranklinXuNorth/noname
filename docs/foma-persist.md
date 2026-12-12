# 仓库 JSON 持久化（设置 / 对局进度 / 背景音乐）

本文说明 `foma/persist-and-restart` 分支引入的持久化能力：把游戏设置、对局进度和背景音乐状态
保存成仓库里的普通 JSON 文件，刷新或重启后自动续上。

实现集中在 `apps/core/noname/util/foma-persist.js` 一个模块里，其它文件只做最小接入。

## 1. 文件与目录

| 文件 | 内容 |
| --- | --- |
| `data/settings.json` | 玩家设置（启用/禁用的扩展包、武将皮肤、常用对局设置……），是 `indexedDB["<prefix>data"].config` 的镜像 |
| `data/save.json` | 模式存档 + 对局快照 + 背景音乐位置 |

- 两个文件都是 **git 跟踪的普通文件**，不进 `.gitignore`；游戏运行时持续更新（节流写盘），
  所以 git 工作区里会一直看到它们处于 modified 状态，这是预期行为。
- 写入走开发服务器自带的文件服务（`packages/fs`，默认 `8089`），路由为
  `/readDataFile`、`/writeDataFile`、`/listDataFiles`。
- 服务端用独立的 `dataDir` 白名单（`--dataDir=../../data`）限制这些接口：
  只能读写 `dataDir` 之下、扩展名为 `.json` 的文件，`../` 越界会被拒绝。
  原有的 `/readFile`、`/writeFile` 等接口权限不变（仍以 `--dirname` 为根）。
- 写盘采用「先写 `*.json.tmp` 再改名」，避免写到一半崩溃把 JSON 写坏。

## 2. 文件格式与迁移

两个文件都有 `schemaVersion`。读取时 `migrateSettings` / `migrateSave` 会：

- `schemaVersion` 缺失（按 0 处理）→ 按早期扁平格式读取并升级到当前版本；
- `schemaVersion` 小于当前值 → 补齐缺失字段，保留未知字段；
- `schemaVersion` 大于当前值 → 视为无法识别，**忽略文件并回退原逻辑**（不会因为旧客户端写坏新文件）。

### `data/settings.json`

```json
{
	"schemaVersion": 1,
	"updatedAt": "2026-01-01T00:00:00.000Z",
	"prefix": "noname_0.9_",
	"config": {
		"mode": "identity",
		"characters": ["standard"],
		"skin": { "liubei": "classic" },
		"characters_mode_config_identity": "n/a"
	},
	"characterSettings": {
		"enabledPacks": ["standard"],
		"skins": { "liubei": "classic" },
		"favourite": [],
		"forbidai": []
	}
}
```

- `config` 是权威数据，结构与 `loadConfig` 消费的 `result` 完全同构：普通设置是扁平的
  `key → value`，模式设置是 `key_mode_config_<mode>`。因此引擎既有的迁移逻辑不需要改。
- `characterSettings` 只是给人看的派生视图，读取时忽略。

### `data/save.json`

```json
{
	"schemaVersion": 1,
	"updatedAt": "2026-01-01T00:00:00.000Z",
	"game": {
		"mode": "identity",
		"submode": "normal",
		"round": 2,
		"phaseNumber": 7,
		"current": 1,
		"phases": ["phaseUse", "phaseDiscard", "phaseJieshu"],
		"phase": "phaseUse",
		"me": 0,
		"zhu": 0,
		"zhong": null,
		"identityShown": false,
		"seatNumSettled": true,
		"players": [
			{
				"position": 0,
				"name": "liubei",
				"name2": null,
				"identity": "zhu",
				"group": "shu",
				"hp": 4,
				"maxHp": 4,
				"hand": [["spade", 7, "sha", null]],
				"equips": [],
				"judges": [],
				"skills": ["jianxiong"],
				"marks": [],
				"storage": {}
			}
		],
		"drawPile": [["heart", 3, "sha", null]],
		"discardPile": []
	},
	"storage": { "identity": { "ladder": { "current": 900 } } },
	"music": {
		"track": "music_default",
		"src": "http://127.0.0.1:8081/audio/background/music_default.mp3",
		"time": 42.31,
		"paused": false,
		"volume": 1
	}
}
```

牌面数组统一是 `[花色, 点数, 牌名, 属性]`，与 `lib.card.list` / `card.init` 的参数顺序一致。

## 3. 三个能力的实现

### 3.1 设置落盘

- 启动：`loadConfig()` 先调 `fomaPersist.bootstrapFromFiles()`，读到有效且**非空**的
  `settings.json` 就用它的 `config` 作为原先 `game.getDB("config")` 的结果；
  文件不存在、解析失败、版本不识别、`config` 为空 → 完全走原 indexedDB 逻辑。
- 写入：包装 `game.saveConfig`，按原引擎同样的规则维护扁平缓存并节流 3 秒写盘，
  页面卸载时用 `keepalive` 请求补写一次。
- 新设置项在一次 `saveConfig` 之后就会进文件；`data/settings.json` 初始为空时不会覆盖已有 indexedDB 设置。

### 3.2 对局进度落盘与恢复

- 采集时机：每个阶段开头（准备/判定/摸牌/出牌/弃牌/结束）抓一次快照，节流 2 秒写盘，
  另外 `beforeunload` /「重启续局」会强制写。
- 快照粒度是「阶段开头」：记录该回合**剩余阶段列表**（`phaseList.slice(num)`，额外阶段原样保留）、
  当前行动者、轮数、`game.phaseNumber`、所有玩家的座位/武将/身份/势力/体力/手牌/装备/判定/
  技能/标记/`storage`，以及牌堆与弃牌堆的牌面顺序。
- 恢复时机：启动时 `prepareResume()` 在 `loadMode` 之后接管
  - `game.chooseCharacter`：有存档时跳过重新选将，直接按存档 `player.init()` 还原武将、身份、势力；
  - `game.phaseLoop`：真正进入回合循环前把上面所有状态灌回去，并把当前角色的 `phase()` 的
    `phaseList` 替换成存档里的「剩余阶段」，然后从该角色继续。
- 因为状态是「阶段开头」的快照，重放该阶段不会重复摸牌、不会重复结算上一个阶段。
- 恢复会同步 `game.players` / `game.dead` / `next` 链条、`game.roundNumber`、`game.phaseNumber`、
  `lib.storage`（模式存档，如战功/天梯分）。

### 3.3 背景音乐续播

- 只有一个 `<audio>` 元素（`ui.backgroundMusic`），不会出现两路音乐叠加；
  恢复过程不改 `volume`，音量仍由 `lib.config.volumn_background` 决定。
- `timeupdate`（节流）、`pause`、`play`、切歌（包装 `game.playBackgroundMusic`）都会记录
  `{track, src, time, paused, volume}` 到 `save.json`。
- 刷新后 `onAfterArena()` 会把曲目切回上次的 `_status.currentMusic`（按曲目键重放，
  自定义/数据库音乐重新解析 URL），等 `loadedmetadata` 后把 `currentTime` 设回上次位置。
  浏览器自动播放策略拦截 `play()` 时保持位置不动，沿用原有的「首次点击继续播放」逻辑。
- 曲目键失效（配置改了/文件删了）时退回原来的选曲逻辑并清掉音乐段，不阻塞启动。

### 3.4 局内「重启续局」

- 对局中右上角系统栏有「重启续局」按钮（和「重来」同一区域，不占用出牌区）。
  点击后：回合约阶段信息 → 强制写 `data/settings.json` + `data/save.json` → `game.reload()`。
- 刷新后按 3.2 / 3.3 自动恢复同一局、同一阶段，音乐接着放。
- 普通「重来 / 再战」仍然开新局：`game.reload` 被包装，非「重启续局」触发的刷新会先清空
  `save.json` 里的对局段（音乐段保留）；`game.over` 结束时也会清空对局段。
- 恢复失败（模式不一致、存档损坏、灌状态抛错）→ 清空对局段、`sessionStorage` 打标记防死循环、
  弹一句明确提示并重新开局，不会白屏；原来的「重来 / 再战」入口仍在。

## 4. 调试接口（保留）

真机验证时无法用鼠标点 canvas，模块在 `window.__fomaDebug` 暴露了只读/调试方法（保留在发行版中，
不影响游戏逻辑）：

| 方法 | 说明 |
| --- | --- |
| `__fomaDebug.status()` | 文件服务是否可用、设置缓存键数、是否有待恢复局面、最近写盘时间 |
| `__fomaDebug.files()` | 重新读取两个文件的内容 |
| `__fomaDebug.flush()` | 立即写盘 |
| `__fomaDebug.snapshot()` | 内存中的 `saveState`、当前阶段信息、实时采集的快照 |
| `__fomaDebug.players()` | 当前所有玩家（座位/武将/体力/手牌/装备/技能/阵亡） |
| `__fomaDebug.round()` | `game.roundNumber` / `game.phaseNumber` / 当前行动者座位 |
| `__fomaDebug.drawPile()` | 牌堆剩余牌面 |
| `__fomaDebug.music()` | `audio.src` / `currentTime` / `duration` / `paused` / `volume` |
| `__fomaDebug.restart()` | 等价于点「重启续局」 |

## 5. 回退与已知限制

- **没有文件服务时**（构建产物、Electron、移动端、普通静态托管）：所有读写都失败并自动降级，
  设置仍写 `indexedDB`、音乐不跨刷新续播、对局不自动恢复——与改动前行为一致。
- 快照只覆盖标准对局状态（身份/国战）。自带状态机的模式（象棋、石头、塔防等）不自动续局；
  模式白名单是 `RESUMABLE_MODES`，不在其中的模式会在启动时提示并重新开局。
- 快照粒度是阶段开头：一个阶段内部、写盘节流窗口内的临时状态（例如正在选择的弹窗）不会恢复。
- 玩家 `additionalSkills`（被其它技能临时赋予的技能映射）没有单独序列化；普通技能、已发动技能、
  标记与 `storage` 会恢复。
- 武将隐藏（`hasHiddenSkill`）只恢复角色本身与 `hiddenSkills` 列表，名牌文字可能显示为真实武将。
- 持续写盘会让 `data/*.json` 长期处于 git modified 状态（需求要求 git 跟踪）。
