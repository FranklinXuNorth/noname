/**
 * FOMA：把游戏设置、对局进度与背景音乐状态落盘到仓库 `data/` 目录。
 *
 * 设计要点（详见 `docs/foma-persist.md`）：
 * - 只在开发服务器（`pnpm dev` 自带文件服务）里生效；接口不可用时**完全退回**原有的
 *   `localStorage` / `indexedDB` 逻辑，不抛错、不白屏。
 * - `data/settings.json` 是 `indexedDB["<prefix>data"].config` 的镜像，启动时优先读它；
 *   两者结构完全同构，所以 `loadConfig` 的既有迁移逻辑不用改。
 * - `data/save.json` 保存「模式存档 + 对局快照 + 音乐位置」。对局快照以「阶段开头」为
 *   检查点，恢复时从保存的那个阶段继续，不重复摸牌/不重复结算上一个阶段。
 * - 所有写盘都经过节流，并且只允许写 `data/` 下的 JSON（服务端 `dataDir` 白名单）。
 */

import { lib, game, ui, get, _status } from "noname";

const SETTINGS_FILE = "settings.json";
const SAVE_FILE = "save.json";
const SETTINGS_SCHEMA = 1;
const SAVE_SCHEMA = 1;
const SETTINGS_THROTTLE = 3000;
const SAVE_THROTTLE = 2000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const RESUME_FAILED_KEY = "foma_resume_failed";
/** 目前只对这套流程与回合循环有完整验证的模式开启自动续局 */
const RESUMABLE_MODES = ["identity", "guozhan"];

const DEFAULT_SETTINGS = {
	schemaVersion: SETTINGS_SCHEMA,
	updatedAt: null,
	prefix: "",
	config: {},
	characterSettings: { enabledPacks: [], skins: {}, favourite: [], forbidai: [] },
};

const DEFAULT_SAVE = {
	schemaVersion: SAVE_SCHEMA,
	updatedAt: null,
	game: null,
	storage: {},
	music: null,
};

function log(...args) {
	console.info("[foma-persist]", ...args);
}
function warn(...args) {
	console.warn("[foma-persist]", ...args);
}

/**
 * 把任意 JS 值转成可 JSON 序列化的副本。
 * 函数、Symbol、DOM 节点等无法序列化的东西会被丢弃，避免 `JSON.stringify` 抛错或写出脏数据。
 *
 * @param {any} value
 * @param {WeakSet<object>} [seen]
 * @param {number} [depth]
 * @returns {any}
 */
function toJSONSafe(value, seen = new WeakSet(), depth = 0) {
	if (value === null) return null;
	const type = typeof value;
	if (type === "number") return Number.isFinite(value) ? value : null;
	if (type === "string" || type === "boolean") return value;
	if (type === "bigint") return String(value);
	if (type !== "object") return void 0;
	if (depth > 8 || seen.has(value)) return void 0;
	seen.add(value);
	let result;
	if (Array.isArray(value)) {
		result = [];
		for (const item of value) {
			const safe = toJSONSafe(item, seen, depth + 1);
			if (safe !== void 0) result.push(safe);
		}
	} else {
		result = {};
		for (const key of Object.keys(value)) {
			const safe = toJSONSafe(value[key], seen, depth + 1);
			if (safe !== void 0) result[key] = safe;
		}
	}
	seen.delete(value);
	return result;
}

/* ------------------------------------------------------------------ */
/* 文件服务：只访问 data/ 下的 JSON（服务端 dataDir 白名单）             */
/* ------------------------------------------------------------------ */

const fileService = {
	available: true,
	warned: false,
	lastError: null,
};

function markFileServiceUnavailable(reason) {
	fileService.available = false;
	fileService.lastError = String(reason);
	if (!fileService.warned) {
		fileService.warned = true;
		warn(`文件服务不可用，已退回 indexedDB/localStorage：${reason}`);
	}
}

/**
 * @param {string} route
 * @param {string} [query]
 * @param {RequestInit} [init]
 */
async function requestData(route, query, init) {
	const url = query ? `${route}?${query}` : route;
	const response = await fetch(url, init);
	const text = await response.text();
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		// 开发服务器对未知路由会回 HTML，说明接口不存在
		throw Object.assign(new Error(`接口 ${route} 不可用（HTTP ${response.status}）`), { missing: true });
	}
	if (!payload || typeof payload !== "object" || typeof payload.success !== "boolean") {
		throw Object.assign(new Error(`接口 ${route} 返回格式不合法`), { missing: true });
	}
	if (!response.ok || !payload.success) {
		throw new Error(String(payload.errorMsg ?? `HTTP ${response.status}`));
	}
	return payload.data;
}

/**
 * 读取 data/ 下的 JSON。
 *
 * @param {string} name
 * @returns {Promise<{ ok: boolean, value?: any, reason?: string, missing?: boolean, text?: string }>}
 */
async function readDataJSON(name) {
	if (!fileService.available) return { ok: false, reason: "文件服务不可用", missing: true };
	try {
		const text = await requestData("/readDataFile", new URLSearchParams({ fileName: name }).toString());
		if (typeof text !== "string") return { ok: false, reason: "返回内容不是文本" };
		try {
			return { ok: true, value: JSON.parse(text) };
		} catch (error) {
			// 文件存在但内容坏了：把原文带回去，调用方可以先备份再重建
			return { ok: false, reason: String(error?.message ?? error), text };
		}
	} catch (error) {
		if (error?.missing) markFileServiceUnavailable(error.message);
		return { ok: false, reason: String(error?.message ?? error), missing: !!error?.missing };
	}
}

/**
 * 写入 data/ 下的 JSON（先写临时文件再改名，服务端负责）。
 *
 * @param {string} name
 * @param {any} value
 * @param {{ keepalive?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
async function writeDataJSON(name, value, options = {}) {
	if (!fileService.available) return false;
	let text;
	try {
		text = JSON.stringify(value, null, "\t");
	} catch (error) {
		warn(`${name} 序列化失败：`, error);
		return false;
	}
	const bytes = new TextEncoder().encode(`${text}\n`);
	if (bytes.length > MAX_FILE_BYTES) {
		warn(`${name} 超过 ${MAX_FILE_BYTES} 字节，跳过写盘（${bytes.length}）`);
		return false;
	}
	try {
		await requestData("/writeDataFile", void 0, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ path: name, data: Array.from(bytes) }),
			keepalive: !!options.keepalive,
		});
		return true;
	} catch (error) {
		if (error?.missing) markFileServiceUnavailable(error.message);
		else warn(`${name} 写入失败：`, error);
		return false;
	}
}

/* ------------------------------------------------------------------ */
/* 状态                                                                */
/* ------------------------------------------------------------------ */

/** 设置镜像（与 indexedDB config store 同构） */
let settingsCache = null;
let settingsReady = false;
let settingsDirty = false;
let settingsTimer = null;
let flushingSettings = false;
let lastSettingsWrite = null;

/** save.json 的内存版本 */
let saveState = { ...DEFAULT_SAVE, storage: {}, music: null };
let saveDirty = false;
let saveTimer = null;
let flushingSave = false;
let lastSaveWrite = null;

/** 启动时读到的待恢复局面 */
let pendingResume = null;
/** 正在执行的恢复（避免恢复过程中再次抓快照） */
let applyingResume = false;
/** 玩家主动「重启续局」触发的 reload，不清空快照 */
let restartingForResume = false;
/** 启动阶段读文件只做一次 */
let bootstrapped = false;
/** save.json 读取失败（文件存在但无法解析）时给用户明确提示 */
let saveFileBroken = false;
/** 恢复音乐时不要记录中途状态 */
let suppressMusicCapture = false;
/** 最近一次音乐续播的结果（调试用） */
let lastMusicRestore = null;

/* ------------------------------------------------------------------ */
/* 设置镜像                                                            */
/* ------------------------------------------------------------------ */

/**
 * `game.saveConfig` 的 storeKey 规则必须和引擎保持一致：
 * 非 mode 配置就是 key，mode 配置是 `key_mode_config_<mode>`。
 *
 * @param {string} key
 * @param {string | boolean} [local]
 */
function toStoreKey(key, local) {
	if (!local) return key;
	const mode = typeof local == "string" ? local : lib.config.mode;
	return `${key}_mode_config_${mode}`;
}

function buildSettingsPayload() {
	const config = settingsCache ?? {};
	return {
		schemaVersion: SETTINGS_SCHEMA,
		updatedAt: new Date().toISOString(),
		prefix: lib.configprefix,
		config,
		// 只是给人看的派生视图，读取时以 config 为准
		characterSettings: {
			enabledPacks: Array.isArray(config.characters) ? config.characters.slice() : [],
			skins: config.skin && typeof config.skin === "object" ? config.skin : {},
			favourite: Array.isArray(config.favouriteCharacter) ? config.favouriteCharacter.slice() : [],
			forbidai: Array.isArray(config.forbidai) ? config.forbidai.slice() : [],
		},
	};
}

/**
 * 设置落盘（节流）。
 *
 * @param {number} [delay]
 */
function scheduleSettingsFlush(delay = SETTINGS_THROTTLE) {
	if (!settingsReady || !settingsCache) return;
	settingsDirty = true;
	if (settingsTimer) return;
	settingsTimer = setTimeout(
		() => {
			settingsTimer = null;
			void flushSettings();
		},
		Math.max(0, delay)
	);
}

/**
 * @param {{ keepalive?: boolean, force?: boolean }} [options]
 */
async function flushSettings(options = {}) {
	if (!settingsReady || !settingsCache) return false;
	if (!settingsDirty && !options.force) return false;
	if (flushingSettings) return false;
	flushingSettings = true;
	try {
		const ok = await writeDataJSON(SETTINGS_FILE, buildSettingsPayload(), options);
		if (ok) {
			settingsDirty = false;
			lastSettingsWrite = Date.now();
		}
		return ok;
	} finally {
		flushingSettings = false;
	}
}

/**
 * 用 `loadConfig` 最终采用的配置初始化镜像，保证第一次落盘就是完整内容。
 *
 * @param {Record<string, any>} [config]
 */
export function primeSettingsCache(config) {
	if (!settingsCache || !Object.keys(settingsCache).length) {
		settingsCache = toJSONSafe(config ?? {}) ?? {};
	}
}

/* ------------------------------------------------------------------ */
/* save.json                                                           */
/* ------------------------------------------------------------------ */

function buildSavePayload() {
	return {
		schemaVersion: SAVE_SCHEMA,
		updatedAt: new Date().toISOString(),
		game: saveState.game ? toJSONSafe(saveState.game) : null,
		storage: toJSONSafe(saveState.storage) ?? {},
		music: saveState.music ? toJSONSafe(saveState.music) : null,
	};
}

/**
 * @param {number} [delay]
 */
function scheduleSave(delay = SAVE_THROTTLE) {
	if (!settingsReady) return;
	saveDirty = true;
	if (saveTimer) return;
	saveTimer = setTimeout(
		() => {
			saveTimer = null;
			void flushSave();
		},
		Math.max(0, delay)
	);
}

/**
 * @param {{ keepalive?: boolean, force?: boolean }} [options]
 */
async function flushSave(options = {}) {
	if (!settingsReady) return false;
	if (!saveDirty && !options.force) return false;
	if (flushingSave) return false;
	flushingSave = true;
	try {
		const ok = await writeDataJSON(SAVE_FILE, buildSavePayload(), options);
		if (ok) {
			saveDirty = false;
			lastSaveWrite = Date.now();
		}
		return ok;
	} finally {
		flushingSave = false;
	}
}

/* ------------------------------------------------------------------ */
/* 迁移                                                                */
/* ------------------------------------------------------------------ */

/**
 * @param {any} raw
 * @returns {{ config: Record<string, any> } | null}
 */
function migrateSettings(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const version = Number(raw.schemaVersion ?? 0);
	if (!Number.isInteger(version) || version < 0 || version > SETTINGS_SCHEMA) {
		warn(`settings.json 的 schemaVersion=${raw.schemaVersion} 无法识别，回退原逻辑`);
		return null;
	}
	let config = raw.config;
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		// v0：早期没有 config 包装，顶层就是扁平配置
		config = {};
		for (const key of Object.keys(raw)) {
			if (!["schemaVersion", "updatedAt", "prefix", "characterSettings"].includes(key)) {
				config[key] = raw[key];
			}
		}
	}
	return { config };
}

/**
 * @param {any} raw
 */
function migrateSave(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const version = Number(raw.schemaVersion ?? 0);
	if (!Number.isInteger(version) || version < 0 || version > SAVE_SCHEMA) {
		warn(`save.json 的 schemaVersion=${raw.schemaVersion} 无法识别，忽略其中内容`);
		return null;
	}
	return {
		schemaVersion: SAVE_SCHEMA,
		updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
		game: raw.game && typeof raw.game === "object" && !Array.isArray(raw.game) ? raw.game : null,
		storage: raw.storage && typeof raw.storage === "object" && !Array.isArray(raw.storage) ? raw.storage : {},
		music: raw.music && typeof raw.music === "object" && !Array.isArray(raw.music) ? raw.music : null,
	};
}

/* ------------------------------------------------------------------ */
/* 快照：采集                                                          */
/* ------------------------------------------------------------------ */

/** @param {any} player */
function positionOf(player) {
	const position = parseInt(player?.dataset?.position);
	return Number.isInteger(position) ? position : -1;
}

/** 所有玩家（含阵亡），按座位排序 */
function allPlayers() {
	const list = [];
	for (const player of game.players ?? []) list.push(player);
	for (const player of game.dead ?? []) if (!list.includes(player)) list.push(player);
	return list.filter(player => positionOf(player) >= 0).sort((a, b) => positionOf(a) - positionOf(b));
}

/** @param {number} position */
function playerByPosition(position) {
	if (!Number.isInteger(position)) return void 0;
	return allPlayers().find(player => positionOf(player) === position);
}

/** @param {any} card */
function cardInfo(card) {
	if (!card || !card.name) return null;
	return [card.suit ?? "none", typeof card.number === "number" ? card.number : (card.number ?? 0), card.name, card.nature ?? null];
}

/** @param {any[]} cards */
function cardsInfo(cards) {
	const result = [];
	for (const card of cards) {
		const info = cardInfo(card);
		if (info) result.push(info);
	}
	return result;
}

/** @param {any} player */
function snapshotPlayer(player) {
	const storage = {};
	for (const key of Object.keys(player.storage ?? {})) {
		storage[key] = toJSONSafe(player.storage[key]);
	}
	return {
		position: positionOf(player),
		name: player.name1 ?? player.name,
		name2: player.name2 ?? null,
		shownName: player.name ?? player.name1,
		nickname: player.node?.nameol?.innerHTML ?? "",
		identity: player.identity ?? null,
		specialIdentity: player.special_identity ?? null,
		group: player.group ?? null,
		side: player.side ?? null,
		isZhu: !!player.isZhu,
		hp: Number(player.hp) || 0,
		maxHp: Number(player.maxHp) || 0,
		hujia: Number(player.hujia) || 0,
		damaged: !!player.damaged,
		turnedOver: typeof player.isTurnedOver === "function" ? player.isTurnedOver() : false,
		linking: typeof player.isLinked === "function" ? player.isLinked() : false,
		linking2: !!player.classList?.contains("linked2"),
		out: typeof player.isOut === "function" ? player.isOut() : false,
		dead: typeof player.isDead === "function" ? player.isDead() : false,
		outCount: Number(player.outCount) || 0,
		phaseNumber: Number(player.phaseNumber) || 0,
		hand: cardsInfo(player.getCards("h")),
		equips: cardsInfo(player.getCards("e")),
		judges: cardsInfo(player.getCards("j")),
		skills: Array.isArray(player.skills) ? player.skills.slice() : [],
		hiddenSkills: Array.isArray(player.hiddenSkills) ? player.hiddenSkills.slice() : [],
		awakenedSkills: Array.isArray(player.awakenedSkills) ? player.awakenedSkills.slice() : [],
		disabledSkills: toJSONSafe(player.disabledSkills) ?? {},
		marks: Object.keys(player.marks ?? {}),
		storage,
	};
}

/**
 * 当前回合事件里还剩哪些阶段。
 * 在阶段开头采集时，列表以当前阶段开头，恢复后从当前阶段重放，正好等价。
 */
function currentPhaseInfo() {
	const event = _status.event;
	if (!event || typeof event.getParent !== "function") return { list: null, phase: null, num: null };
	let phaseEvent;
	try {
		phaseEvent = event.getParent(evt => evt.name === "phase", false, true);
	} catch {
		phaseEvent = void 0;
	}
	if (!phaseEvent || !Array.isArray(phaseEvent.phaseList) || phaseEvent.phaseList.length === 0) {
		return { list: null, phase: null, num: null };
	}
	const num = Number.isInteger(phaseEvent.num) ? phaseEvent.num : 0;
	const list = phaseEvent.phaseList.slice(num);
	const phase = typeof list[0] === "string" ? list[0].split("|")[0].split("-")[0] : null;
	return { list, phase, num };
}

function isGameRunning() {
	return settingsReady && !applyingResume && Array.isArray(game.players) && game.players.length > 0 && !game.online && !_status.connectMode && !_status.video && !_status.replayvideo && !_status.over && !_status.reloading;
}

/**
 * 采集当前局面。
 *
 * @param {{ list?: string[] | null, phase?: string | null }} [phaseInfo]
 */
function collectSnapshot(phaseInfo = {}) {
	if (!isGameRunning()) return null;
	const players = allPlayers();
	if (!players.length) return null;
	let info = phaseInfo;
	if (!info.list) info = currentPhaseInfo();
	const current = _status.currentPhase ?? (_status.event?.player && positionOf(_status.event.player) >= 0 ? _status.event.player : players[0]);
	return {
		mode: lib.config.mode,
		submode: _status.mode ?? null,
		round: Number(game.roundNumber) || 0,
		phaseNumber: Number(game.phaseNumber) || 0,
		current: positionOf(current),
		phases: Array.isArray(info.list) ? info.list.slice() : null,
		phase: info.phase ?? null,
		me: positionOf(game.me),
		zhu: game.zhu && positionOf(game.zhu) >= 0 ? positionOf(game.zhu) : null,
		zhong: game.zhong && positionOf(game.zhong) >= 0 ? positionOf(game.zhong) : null,
		identityShown: !!_status.identityShown,
		seatNumSettled: !!_status.seatNumSettled,
		players: players.map(snapshotPlayer),
		drawPile: cardsInfo(ui.cardPile ? Array.from(ui.cardPile.childNodes) : []),
		discardPile: cardsInfo(ui.discardPile ? Array.from(ui.discardPile.childNodes) : []),
	};
}

/* ------------------------------------------------------------------ */
/* 快照：恢复                                                          */
/* ------------------------------------------------------------------ */

function setClass(node, name, enabled) {
	if (!node?.classList) return;
	if (enabled) node.classList.add(name);
	else node.classList.remove(name);
}

/** 清空玩家身上所有牌（不进入弃牌堆，恢复时会重建） */
function clearPlayerCards(player) {
	for (const position of ["h", "e", "j"]) {
		for (const card of player.getCards(position).slice()) {
			try {
				card.fix?.();
				card.remove();
			} catch {
				/* 忽略单张牌清理失败 */
			}
		}
	}
}

/**
 * 同步技能：先删掉多出来的，再补上少了的（补的过程会注册触发技）。
 *
 * @param {any} player
 * @param {any} saved
 */
function syncSkills(player, saved) {
	const wanted = Array.isArray(saved.skills) ? saved.skills.slice() : [];
	const wantedSet = new Set(wanted);
	for (const skill of (player.skills ?? []).slice()) {
		if (wantedSet.has(skill) || skill === "counttrigger") continue;
		if (lib.skill[skill]?.fixed) continue;
		try {
			player.removeSkill(skill);
		} catch (error) {
			warn(`移除技能 ${skill} 失败：`, error);
		}
	}
	for (const skill of wanted) {
		if (player.skills?.includes(skill)) continue;
		if (!lib.skill[skill]) continue;
		try {
			player.addSkill(skill, true, true);
		} catch (error) {
			warn(`恢复技能 ${skill} 失败：`, error);
		}
	}
	const hidden = Array.isArray(saved.hiddenSkills) ? saved.hiddenSkills : [];
	player.hiddenSkills = hidden.filter(skill => !!lib.skill[skill]);
	const awakened = Array.isArray(saved.awakenedSkills) ? saved.awakenedSkills : [];
	for (const skill of awakened) {
		if (!player.skills?.includes(skill) || player.awakenedSkills?.includes(skill)) continue;
		try {
			player.awakenSkill(skill);
		} catch (error) {
			warn(`恢复已发动技能 ${skill} 失败：`, error);
		}
	}
	if (saved.disabledSkills && typeof saved.disabledSkills === "object") {
		player.disabledSkills = toJSONSafe(saved.disabledSkills) ?? {};
	}
}

/**
 * 按快照恢复武将、身份、势力。这一步在 `game.chooseCharacter` 被跳过时执行，
 * 保证后续模式流程（主公加成、gameStart 等）拿到的就是原局角色。
 *
 * @param {any} snapshot
 */
function restoreCharacters(snapshot) {
	const players = allPlayers();
	const savedPlayers = Array.isArray(snapshot.players) ? snapshot.players : [];
	if (players.length !== savedPlayers.length) {
		throw new Error(`玩家数量不一致（当前 ${players.length}，存档 ${savedPlayers.length}）`);
	}
	const byPosition = new Map(players.map(player => [positionOf(player), player]));
	if ((snapshot.me ?? 0) !== 0) {
		throw new Error("存档里的玩家不是 1 号位（暂不支持）");
	}
	_status.identityShown = !!snapshot.identityShown;
	for (const saved of savedPlayers) {
		const player = byPosition.get(saved.position);
		if (!player) throw new Error(`找不到座位 ${saved.position}`);
		if (!lib.character[saved.name]) throw new Error(`武将 ${saved.name} 不存在`);
		player.init(saved.name, saved.name2 ?? void 0);
		if (saved.shownName && saved.shownName !== player.name) player.name = saved.shownName;
		player.identity = saved.identity ?? player.identity;
		player.special_identity = saved.specialIdentity ?? void 0;
		player.group = saved.group ?? player.group;
		player.side = saved.side ?? null;
		player.isZhu = !!saved.isZhu;
		if (typeof player.setIdentity === "function") player.setIdentity();
		if (player.group && typeof get.groupnature === "function") {
			player.node.name.dataset.nature = get.groupnature(player.group);
		}
		player.update?.();
	}
	game.zhu = playerByPosition(snapshot.zhu) ?? game.zhu;
	game.zhong = playerByPosition(snapshot.zhong) ?? game.zhong;
	if (snapshot.me != null) game.me = playerByPosition(snapshot.me) ?? game.me;
}

/** @param {any} info */
function createCardFromInfo(info) {
	if (!Array.isArray(info) || !info[2]) return null;
	const [suit, number, name, nature] = info;
	const card = ui.create.card(ui.special);
	card.init([suit ?? "none", number ?? 0, name, nature ?? null]);
	return card;
}

/** @param {any[]} infos */
function createCards(infos) {
	const cards = [];
	for (const info of Array.isArray(infos) ? infos : []) {
		const card = createCardFromInfo(info);
		if (card) cards.push(card);
	}
	return cards;
}

/** 按快照把一名玩家的牌和属性灌回去 */
function restorePlayer(player, saved) {
	clearPlayerCards(player);
	syncSkills(player, saved);

	player.hp = Number(saved.hp) || 0;
	player.maxHp = Number(saved.maxHp) || 0;
	player.hujia = Number(saved.hujia) || 0;
	player.damaged = !!saved.damaged;
	player.outCount = Number(saved.outCount) || 0;
	player.phaseNumber = Number(saved.phaseNumber) || 0;
	setClass(player, "turnedover", !!saved.turnedOver);
	setClass(player, "out", !!saved.out);
	setClass(player, "linked", !!saved.linking && !saved.linking2);
	setClass(player, "linked2", !!saved.linking2);

	player.storage = {};
	for (const key of Object.keys(saved.storage ?? {})) {
		const value = toJSONSafe(saved.storage[key]);
		if (value !== void 0) player.storage[key] = value;
	}
	for (const skill of Object.keys(player.marks ?? {})) {
		if (typeof player.unmarkSkill === "function") {
			try {
				player.unmarkSkill(skill);
			} catch {
				/* 忽略 */
			}
		}
	}
	for (const mark of Array.isArray(saved.marks) ? saved.marks : []) {
		if (typeof player.markSkill === "function" && lib.skill[mark]) {
			try {
				player.markSkill(mark);
			} catch (error) {
				warn(`恢复标记 ${mark} 失败：`, error);
			}
		}
	}

	const hand = createCards(saved.hand);
	if (hand.length) player.directgain(hand, false);
	const judges = createCards(saved.judges);
	for (const card of judges) {
		card.fix?.();
		player.node.judges.appendChild(card);
	}
	const equips = createCards(saved.equips);
	for (const card of equips) {
		card.fix?.();
		player.node.equips.appendChild(card);
	}
	const equipSkills = equips.length && typeof get.skillsFromEquips === "function" ? get.skillsFromEquips(equips) : [];
	for (const skill of equipSkills) {
		if (!player.skills?.includes(skill) && lib.skill[skill]) {
			try {
				player.addSkill(skill, true, true);
			} catch {
				/* 忽略 */
			}
		}
	}
	if (saved.nickname && game.me === player && player.node.nameol) {
		player.node.nameol.innerHTML = saved.nickname;
	}
	player.update?.();
}

/** 让阵亡玩家表现成阵亡状态（不重放死亡结算） */
function applyDeadState(player) {
	player.classList.add("dead");
	player.classList.remove("turnedover", "out");
	player.hp = 0;
	if (player.node) {
		if (player.node.hp) player.node.hp.style.display = "none";
		if (player.node.count) {
			player.node.count.innerHTML = "0";
			player.node.count.style.display = "none";
		}
		if (player.node.equips) player.node.equips.style.display = "none";
	}
}

/** 恢复牌堆/弃牌堆（保持顺序：牌堆第 0 张是下一张要摸的牌） */
function restorePiles(snapshot) {
	if (ui.cardPile) {
		ui.cardPile.innerHTML = "";
		const drawPile = Array.isArray(snapshot.drawPile) ? snapshot.drawPile : [];
		for (let i = drawPile.length - 1; i >= 0; i--) {
			const card = createCardFromInfo(drawPile[i]);
			if (card) ui.cardPile.appendChild(card);
		}
	}
	if (ui.discardPile) {
		ui.discardPile.innerHTML = "";
		for (const info of Array.isArray(snapshot.discardPile) ? snapshot.discardPile : []) {
			const card = createCardFromInfo(info);
			if (card) ui.discardPile.appendChild(card);
		}
	}
	game.updateRoundNumber?.();
}

/** 重建 players/dead 数组与 next/previous 链条 */
function rebuildPlayerOrder() {
	const players = allPlayers();
	const dead = players.filter(player => player.isDead());
	const alive = players.filter(player => !player.isDead());
	game.players = alive;
	game.dead = dead;
	for (let i = 0; i < players.length; i++) {
		const player = players[i];
		player.next = players[(i + 1) % players.length];
		player.previous = players[(i - 1 + players.length) % players.length];
	}
}

/**
 * 把快照应用到当前已初始化的对局上。
 *
 * @param {any} snapshot
 */
function applyResume(snapshot) {
	if (!snapshot || snapshot.mode !== lib.config.mode) {
		throw new Error(`模式不一致（当前 ${lib.config.mode}，存档 ${snapshot?.mode}）`);
	}
	if (snapshot.submode != null && _status.mode != null && snapshot.submode !== _status.mode) {
		throw new Error(`子模式不一致（当前 ${_status.mode}，存档 ${snapshot.submode}）`);
	}
	applyingResume = true;
	try {
		restoreCharacters(snapshot);
		const savedPlayers = Array.isArray(snapshot.players) ? snapshot.players : [];
		const byPosition = new Map(allPlayers().map(player => [positionOf(player), player]));
		for (const saved of savedPlayers) {
			const player = byPosition.get(saved.position);
			if (!player) continue;
			restorePlayer(player, saved);
			if (saved.dead) applyDeadState(player);
		}
		rebuildPlayerOrder();
		restorePiles(snapshot);
		game.phaseNumber = Number(snapshot.phaseNumber) || 0;
		_status.discarded = [];
		if (Array.isArray(_status.dying)) _status.dying = [];
		_status.currentPhase = playerByPosition(snapshot.current) ?? _status.currentPhase;
		// 交给这次恢复的回合继续判定轮次；把「上一个行动者」指成当前角色，避免重复加轮
		_status.lastPhasedPlayer = _status.currentPhase;
		game.roundNumber = Number(snapshot.round) || 0;
		game.updateRoundNumber?.();
		ui.updatehl?.();
	} finally {
		applyingResume = false;
	}
}

/**
 * 覆盖下一回合的 phaseList：恢复时只跑存档里剩下的阶段。
 *
 * @param {any} player
 * @param {string[] | null} phases
 */
function installPhaseListOverride(player, phases) {
	if (!player || !Array.isArray(phases) || !phases.length) return false;
	const original = player.phase;
	const wrapped = function (...args) {
		if (player.phase === wrapped) player.phase = original;
		const event = original.apply(this, args);
		event.phaseList = phases.slice();
		event.num = 0;
		return event;
	};
	player.phase = wrapped;
	return true;
}

/**
 * 恢复失败：清快照、提示、重新开始一局（不白屏、不死循环）。
 *
 * @param {any} error
 */
function onResumeFailed(error) {
	warn("局面恢复失败，改为重新开始：", error);
	const detail = String(error?.message ?? error ?? "未知错误");
	saveState.game = null;
	applyingResume = false;
	try {
		sessionStorage.setItem(RESUME_FAILED_KEY, "1");
	} catch {
		/* 忽略 */
	}
	void flushSave({ force: true });
	alert(`局面恢复失败（${detail}），已改为重新开始本局。\n你可以点击「重来」重新开局。`);
	game.reload();
}

function announceResume(snapshot) {
	const me = playerByPosition(snapshot.current);
	const name = me ? get.translation(me.name) : "";
	const phaseText = snapshot.phase ?? "";
	log("已恢复对局", { mode: snapshot.mode, round: snapshot.round, current: name, phase: phaseText });
	if (typeof game.log === "function") {
		game.log(`#g已从仓库存档恢复局面（第${snapshot.round ?? "?"}轮${phaseText ? `，${phaseText}` : ""}）`);
	}
	ui.fomaRestart?.classList.add("glow");
	setTimeout(() => ui.fomaRestart?.classList.remove("glow"), 2000);
}

/* ------------------------------------------------------------------ */
/* 音乐                                                                */
/* ------------------------------------------------------------------ */

function captureMusic(pausedOverride) {
	const audio = ui.backgroundMusic;
	if (!audio || !audio.src) return saveState.music;
	if (lib.config.background_music === "music_off") return null;
	const track = typeof _status.currentMusic === "string" ? _status.currentMusic : null;
	return {
		track,
		src: String(audio.currentSrc || audio.src || ""),
		time: Number.isFinite(audio.currentTime) ? Math.round(audio.currentTime * 1000) / 1000 : 0,
		paused: typeof pausedOverride === "boolean" ? pausedOverride : !!audio.paused,
		volume: audio.volume,
	};
}

function canResumeTrack(track) {
	if (typeof track !== "string" || !track) return false;
	if (track === "music_custom") return typeof lib.config.background_music_src === "string" && !!lib.config.background_music_src;
	return (lib.config.all?.background_music ?? []).includes(track);
}

function onMusicTimeUpdate() {
	if (suppressMusicCapture) return;
	const music = captureMusic();
	if (!music) return;
	saveState.music = music;
	scheduleSave();
}

/**
 * 刷新后把 BGM 接回上次的曲目和位置。
 *
 * @param {HTMLAudioElement} audio
 */
function restoreMusicState(audio) {
	const saved = saveState.music;
	if (!saved || lib.config.background_music === "music_off") return;
	const seek = () => {
		const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
		let target = Math.max(0, Number(saved.time) || 0);
		if (duration > 0) target = Math.min(target, Math.max(0, duration - 0.25));
		try {
			audio.currentTime = target;
		} catch (error) {
			warn("设置音乐进度失败：", error);
		}
		lastMusicRestore = { track: saved.track ?? null, seekedTo: target, savedTime: Number(saved.time) || 0, paused: !!saved.paused, at: Date.now() };
		if (!saved.paused) {
			const promise = audio.play();
			if (promise && typeof promise.catch === "function") promise.catch(() => {});
		}
		log("音乐续播", { track: saved.track, target, paused: !!saved.paused, volume: audio.volume });
	};
	// 优先按曲目键还原成“同一首”，失败再退回已解析的 src
	suppressMusicCapture = true;
	try {
		if (canResumeTrack(saved.track) && saved.track !== _status.currentMusic) {
			_status.tempMusic = saved.track;
			game.playBackgroundMusic();
			delete _status.tempMusic;
		} else if (/^https?:/i.test(saved.src ?? "") && audio.src !== saved.src && saved.track === null) {
			audio.src = saved.src;
		}
	} catch (error) {
		warn("切换回上次曲目失败：", error);
	} finally {
		suppressMusicCapture = false;
	}
	if (audio.readyState >= 1) seek();
	else audio.addEventListener("loadedmetadata", seek, { once: true });
}

/** 绑定音乐事件（只绑一次） */
function bindMusic() {
	const audio = ui.backgroundMusic;
	if (!audio) return;
	if (!audio.__fomaBound) {
		audio.__fomaBound = true;
		audio.addEventListener("timeupdate", onMusicTimeUpdate);
		audio.addEventListener("pause", () => {
			if (suppressMusicCapture) return;
			saveState.music = captureMusic(true);
			scheduleSave(0);
		});
		audio.addEventListener("play", () => {
			if (suppressMusicCapture) return;
			saveState.music = captureMusic(false);
			scheduleSave(0);
		});
		const originalPlay = game.playBackgroundMusic;
		if (typeof originalPlay === "function" && !originalPlay.__fomaWrapped) {
			const wrapped = function (...args) {
				if (!suppressMusicCapture) {
					const previous = captureMusic();
					if (previous) saveState.music = previous;
				}
				const result = originalPlay.apply(this, args);
				if (!suppressMusicCapture) {
					saveState.music = captureMusic();
					scheduleSave(0);
				}
				return result;
			};
			wrapped.__fomaWrapped = true;
			game.playBackgroundMusic = wrapped;
		}
	}
	restoreMusicState(audio);
}

/* ------------------------------------------------------------------ */
/* 引擎钩子                                                            */
/* ------------------------------------------------------------------ */

/** 每个阶段开头抓一次快照（恢复时正好从这个阶段重放） */
function installPhaseHooks() {
	const proto = lib.element?.Player?.prototype;
	if (!proto || proto.__fomaPhaseHooked) return;
	proto.__fomaPhaseHooked = true;
	for (const name of ["phaseZhunbei", "phaseJudge", "phaseDraw", "phaseUse", "phaseDiscard", "phaseJieshu"]) {
		const original = proto[name];
		if (typeof original !== "function") continue;
		proto[name] = function (...args) {
			if (isGameRunning()) {
				try {
					const info = currentPhaseInfo();
					const snapshot = collectSnapshot({ list: info.list, phase: name });
					if (snapshot) {
						saveState.game = snapshot;
						scheduleSave();
					}
				} catch (error) {
					warn("抓取局面快照失败：", error);
				}
			}
			return original.apply(this, args);
		};
	}
}

/** 接管 phaseLoop：有存档时先把状态灌回去，再从存档角色继续 */
function installPhaseLoopHook() {
	if (game.phaseLoop?.__fomaWrapped) return;
	const original = game.phaseLoop;
	if (typeof original !== "function") return;
	const wrapped = function (player) {
		if (!pendingResume) return original.apply(this, arguments);
		const snapshot = pendingResume;
		pendingResume = null;
		try {
			applyResume(snapshot);
			const resumePlayer = playerByPosition(snapshot.current) ?? player;
			installPhaseListOverride(resumePlayer, snapshot.phases);
			announceResume(snapshot);
			const event = original.call(this, resumePlayer);
			scheduleSave(0);
			return event;
		} catch (error) {
			onResumeFailed(error);
			return original.apply(this, arguments);
		}
	};
	wrapped.__fomaWrapped = true;
	game.phaseLoop = wrapped;
}

/** 跳过重新选将：直接用存档里的武将 */
function installChooseCharacterHook() {
	const original = game.chooseCharacter;
	if (typeof original !== "function" || original.__fomaWrapped) return;
	const wrapped = function (...args) {
		if (!pendingResume) return original.apply(this, args);
		try {
			restoreCharacters(pendingResume);
			log("已按存档恢复武将，跳过选将");
			return void 0;
		} catch (error) {
			warn("按存档恢复武将失败，退回正常选将：", error);
			pendingResume = null;
			return original.apply(this, args);
		}
	};
	wrapped.__fomaWrapped = true;
	game.chooseCharacter = wrapped;
}

/** 「重启续局」按钮 */
function installRestartButton() {
	if (ui.fomaRestart || typeof ui.create?.system !== "function") return;
	try {
		ui.fomaRestart = ui.create.system("重启续局", () => void restartAndResume(), true);
	} catch (error) {
		warn("创建「重启续局」按钮失败：", error);
	}
}

/** `game.reload`：普通刷新前先放弃当前局面，但保留音乐进度 */
function installReloadHook() {
	if (game.reload?.__fomaWrapped) return;
	const original = game.reload;
	if (typeof original !== "function") return;
	const wrapped = function (...args) {
		if (!restartingForResume) {
			saveState.game = null;
			saveDirty = true;
			void flushSave({ force: true, keepalive: true });
		}
		return original.apply(this, args);
	};
	wrapped.__fomaWrapped = true;
	game.reload = wrapped;
}

/** `game.over`：对局结束后不要再续局 */
function installOverHook() {
	if (game.over?.__fomaWrapped) return;
	const original = game.over;
	if (typeof original !== "function") return;
	const wrapped = function (...args) {
		saveState.game = null;
		saveDirty = true;
		void flushSave({ force: true });
		return original.apply(this, args);
	};
	wrapped.__fomaWrapped = true;
	game.over = wrapped;
}

/** `game.saveConfig`：镜像到 settings.json */
function installSaveConfigHook() {
	if (game.saveConfig?.__fomaWrapped) return;
	const original = game.saveConfig;
	if (typeof original !== "function") return;
	const wrapped = function (key, value, local, callback) {
		const result = original.apply(this, arguments);
		try {
			if (settingsReady && settingsCache) {
				const storeKey = toStoreKey(key, local);
				const safe = toJSONSafe(value);
				if (safe === void 0) delete settingsCache[storeKey];
				else settingsCache[storeKey] = safe;
				scheduleSettingsFlush();
			}
		} catch (error) {
			warn("镜像设置失败：", error);
		}
		return result;
	};
	wrapped.__fomaWrapped = true;
	game.saveConfig = wrapped;
}

/** `game.save`：把模式存档同步进 save.json */
function installGameSaveHook() {
	if (game.save?.__fomaWrapped) return;
	const original = game.save;
	if (typeof original !== "function") return;
	const wrapped = function (...args) {
		const result = original.apply(this, args);
		try {
			if (settingsReady && lib.storage && typeof lib.storage === "object") {
				saveState.storage[lib.config.mode] = toJSONSafe(lib.storage) ?? {};
				scheduleSave();
			}
		} catch (error) {
			warn("镜像模式存档失败：", error);
		}
		return result;
	};
	wrapped.__fomaWrapped = true;
	game.save = wrapped;
}

/* ------------------------------------------------------------------ */
/* 对外接口（由 init/index.ts 在固定时机调用）                          */
/* ------------------------------------------------------------------ */

/**
 * 启动第一步：读两个文件。
 * 返回 `settings.json` 里的扁平配置（有效时），调用方用它替代 indexedDB 的 `result`。
 *
 * @returns {Promise<Record<string, any> | null>}
 */
export async function bootstrapFromFiles() {
	if (bootstrapped) return settingsCache ? { ...settingsCache } : null;
	bootstrapped = true;
	const settings = await readDataJSON(SETTINGS_FILE);
	if (settings.ok) {
		const migrated = migrateSettings(settings.value);
		if (migrated) {
			const config = toJSONSafe(migrated.config) ?? {};
			// 空文件视同“还没写过”，避免用空配置覆盖掉用户已有的 indexedDB 设置
			if (Object.keys(config).length) {
				settingsCache = config;
				log(`已从 ${SETTINGS_FILE} 读取设置（${Object.keys(settingsCache).length} 个键）`);
			}
		}
	} else if (settings.text != null) {
		warn(`${SETTINGS_FILE} 内容无法解析，已备份为 ${SETTINGS_FILE}.broken.json，本次回退 indexedDB：`, settings.reason);
		void writeDataJSON(`${SETTINGS_FILE}.broken.json`, { backedUpAt: new Date().toISOString(), reason: settings.reason, content: settings.text });
	} else if (!settings.missing) {
		warn(`${SETTINGS_FILE} 读取失败，回退 indexedDB：`, settings.reason);
	}
	const save = await readDataJSON(SAVE_FILE);
	if (save.ok) {
		const migrated = migrateSave(save.value);
		if (migrated) {
			saveState = migrated;
			if (migrated.game) pendingResume = migrated.game;
		} else {
			saveFileBroken = true;
		}
	} else if (save.text != null) {
		// 文件在但坏了：先备份原文，再按“没有存档”处理，绝不阻塞启动
		saveFileBroken = true;
		warn(`${SAVE_FILE} 内容无法解析，已备份为 ${SAVE_FILE}.broken.json：`, save.reason);
		void writeDataJSON(`${SAVE_FILE}.broken.json`, { backedUpAt: new Date().toISOString(), reason: save.reason, content: save.text });
	} else if (!save.missing) {
		warn(`${SAVE_FILE} 读取失败，本次不续局：`, save.reason);
	}
	settingsReady = true;
	return settingsCache ? { ...settingsCache } : null;
}

/** 启动第二步：用文件里的模式存档覆盖 indexedDB 读到的 `lib.storage` */
export function applySavedModeStorage() {
	const mode = lib.config?.mode;
	const saved = mode ? saveState.storage?.[mode] : null;
	if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
	lib.storage = toJSONSafe(saved) ?? {};
	log(`已从 ${SAVE_FILE} 恢复模式存档：${mode}`);
}

/** 启动第三步（`loadMode` 之后）：决定是否续局并安装钩子 */
export function prepareResume() {
	installPhaseHooks();
	installPhaseLoopHook();
	installChooseCharacterHook();
	if (!pendingResume) {
		if (saveFileBroken) {
			alert(`${SAVE_FILE} 内容无法解析，已备份为 ${SAVE_FILE}.broken.json，本次重新开始本局。`);
		}
		return;
	}
	let failedBefore = false;
	try {
		failedBefore = sessionStorage.getItem(RESUME_FAILED_KEY) === "1";
		if (failedBefore) sessionStorage.removeItem(RESUME_FAILED_KEY);
	} catch {
		/* 忽略 */
	}
	if (failedBefore) {
		warn("上一次恢复失败，本次直接重新开局");
		pendingResume = null;
		saveState.game = null;
		void flushSave({ force: true });
		return;
	}
	if (pendingResume.mode !== lib.config.mode) {
		warn(`存档模式（${pendingResume.mode}）与当前模式（${lib.config.mode}）不一致，放弃续局`);
		pendingResume = null;
		saveState.game = null;
		void flushSave({ force: true });
		return;
	}
	if (!RESUMABLE_MODES.includes(pendingResume.mode)) {
		warn(`模式 ${pendingResume.mode} 暂不支持自动续局，本次重新开局`);
		alert(`当前模式（${lib.translate?.[pendingResume.mode] ?? pendingResume.mode}）暂不支持自动恢复局面，已重新开始本局。`);
		pendingResume = null;
		return;
	}
	log(`发现可恢复局面：第 ${pendingResume.round} 轮 / ${pendingResume.phase ?? "?"}`);
}

/** 启动第四步（`ui.create.arena` 之后）：音乐续播 + 按钮 */
export function onAfterArena() {
	installRestartButton();
	try {
		bindMusic();
	} catch (error) {
		warn("音乐续播初始化失败：", error);
	}
}

/**
 * 局内「重启续局」：强制写盘 → 刷新 → 启动时自动恢复。
 *
 * @returns {Promise<void>}
 */
export async function restartAndResume() {
	if (!isGameRunning()) {
		alert("当前没有进行中的对局，无法重启续局。");
		return;
	}
	const info = currentPhaseInfo();
	let snapshot;
	try {
		snapshot = collectSnapshot({ list: info.list, phase: info.phase });
	} catch (error) {
		warn("采集局面失败：", error);
	}
	if (!snapshot) {
		alert("保存当前局面失败，已取消重启。");
		return;
	}
	// 在判定/摸牌阶段中途保存时，这些阶段的效果已经体现在牌上，恢复时跳过该阶段
	if (["phaseZhunbei", "phaseJudge", "phaseDraw"].includes(snapshot.phase) && Array.isArray(snapshot.phases) && snapshot.phases.length > 1) {
		snapshot.phases = snapshot.phases.slice(1);
	}
	saveState.game = snapshot;
	saveState.music = captureMusic();
	restartingForResume = true;
	const ok = await flushAll({ force: true });
	if (!ok) warn("写盘失败，仍尝试刷新（启动前请确认 data 目录可写）");
	game.reload();
}

/**
 * 立即写两个文件。
 *
 * @param {{ keepalive?: boolean, force?: boolean }} [options]
 */
export async function flushAll(options = {}) {
	const results = await Promise.allSettled([flushSettings(options), flushSave(options)]);
	return results.every(result => result.status === "fulfilled" && result.value);
}

/** 暴露给验证用的调试接口（保留，见 docs/foma-persist.md） */
function installDebugAPI() {
	window.__fomaDebug = {
		status: () => ({
			settingsReady,
			fileService: { ...fileService },
			settingsKeys: settingsCache ? Object.keys(settingsCache).length : 0,
			hasResumePending: !!pendingResume,
			hasGameSnapshot: !!saveState.game,
			lastSettingsWrite,
			lastSaveWrite,
		}),
		files: async () => ({ settings: await readDataJSON(SETTINGS_FILE), save: await readDataJSON(SAVE_FILE) }),
		flush: (options = { force: true }) => flushAll(options),
		snapshot: () => ({ state: saveState, phase: currentPhaseInfo(), game: collectSnapshot() }),
		music: () => {
			const audio = ui.backgroundMusic;
			return {
				src: audio?.src ?? null,
				currentTime: audio?.currentTime ?? null,
				duration: audio?.duration ?? null,
				paused: audio?.paused ?? null,
				volume: audio?.volume ?? null,
				track: _status.currentMusic ?? null,
				restored: lastMusicRestore,
			};
		},
		players: () =>
			allPlayers().map(player => ({
				position: positionOf(player),
				name: player.name1 ?? player.name,
				name2: player.name2 ?? null,
				identity: player.identity ?? null,
				group: player.group ?? null,
				hp: player.hp,
				maxHp: player.maxHp,
				hand: cardsInfo(player.getCards("h")),
				equips: cardsInfo(player.getCards("e")),
				judges: cardsInfo(player.getCards("j")),
				skills: (player.skills ?? []).slice(),
				dead: player.isDead(),
			})),
		round: () => ({ round: game.roundNumber, phaseNumber: game.phaseNumber, current: positionOf(_status.currentPhase ?? {}) }),
		drawPile: () => (ui.cardPile ? cardsInfo(Array.from(ui.cardPile.childNodes)) : []),
		restart: () => restartAndResume(),
	};
}

/** 页面关闭前尽力补写一次（keepalive 让请求在卸载后继续） */
function installUnloadHooks() {
	const onLeave = () => {
		try {
			saveState.music = captureMusic();
		} catch {
			/* 忽略 */
		}
		void flushAll({ keepalive: true, force: true });
	};
	window.addEventListener("beforeunload", onLeave);
	window.addEventListener("pagehide", onLeave);
}

installSaveConfigHook();
installGameSaveHook();
installReloadHook();
installOverHook();
installDebugAPI();
installUnloadHooks();
