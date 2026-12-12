import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import cors from "@fastify/cors";
import fs from "fs/promises";
import path from "path";
import { cwd } from "process";
import { exec } from "child_process";

interface JsonResult<T = any> {
	success: boolean;
	code: number;
	errorMsg?: string;
	data?: T;
}

const successfulJson = <T = any>(data?: T): JsonResult<T> => ({
	success: true,
	code: 200,
	data,
});
const failedJson = <T = any>(code: number, message?: string): JsonResult<T> => ({
	success: false,
	code,
	errorMsg: message,
});

export const defaultConfig = {
	server: false,
	port: 8089,
	debug: false,
	dirname: cwd(),
	/**
	 * 独立的“数据目录”，用于存放游戏自身要落盘的 JSON（设置/对局存档等）。
	 *
	 * 它通常位于 `dirname` 之外（仓库根的 `data/`），所以不能复用 `dirname` 的白名单；
	 * 为空时不开放数据读写接口。详见 `createDataHandler`。
	 */
	dataDir: "",
};

function createFsHandler(dirname: string) {
	const join = (url: string) => path.join(dirname, url);
	// 比较前给 dirname 补上路径分隔符，否则同级的 `${dirname}-backup` 之类目录会被当成项目内路径
	const prefix = dirname.endsWith(path.sep) ? dirname : dirname + path.sep;
	const isInProject = (url: string) => {
		const full = path.resolve(join(url));
		return full === dirname || full.startsWith(prefix);
	};

	const ensureSafe = (url: string) => {
		if (!isInProject(url)) throw new Error(`只能访问 ${dirname} 下的资源`);
		return join(url);
	};

	const wrap = <Q, R>(fn: (query: Q) => Promise<R>) => {
		return async (req: any) => {
			try {
				return successfulJson(await fn(req.method == "POST" ? req.body : req.query));
			} catch (e: any) {
				return failedJson(400, String(e));
			}
		};
	};

	return { join, ensureSafe, wrap };
}

/**
 * 数据目录读写白名单。
 *
 * 与 `createFsHandler` 的 `dirname` 白名单相互独立：这里只服务于游戏落盘用的 JSON 文件，
 * 约定必须位于 `dataDir` 之内、且扩展名为 `.json`，避免把“能写设置文件”变成“能写任意文件”。
 */
function createDataHandler(dataDir: string) {
	const root = path.resolve(dataDir);
	const prefix = root.endsWith(path.sep) ? root : root + path.sep;

	const ensureSafeData = (url: unknown) => {
		if (typeof url != "string" || !url.trim()) {
			throw new Error("缺少文件名");
		}
		const full = path.resolve(root, url);
		if (full === root) {
			throw new Error("需要指定文件名");
		}
		if (!full.startsWith(prefix)) {
			throw new Error(`只能访问 ${root} 下的文件`);
		}
		if (path.extname(full) !== ".json") {
			throw new Error("只允许读写 .json 文件");
		}
		return full;
	};

	/** 列目录用：允许 dataDir 本身，但仍禁止越界 */
	const ensureSafeDir = (url: unknown) => {
		if (typeof url != "string" || !url.trim()) {
			return root;
		}
		const full = path.resolve(root, url);
		if (full !== root && !full.startsWith(prefix)) {
			throw new Error(`只能访问 ${root} 下的文件`);
		}
		return full;
	};

	return { root, ensureSafeData, ensureSafeDir };
}

export default function createApp(config: Partial<typeof defaultConfig> = {}) {
	const cfg = { ...defaultConfig, ...config };
	cfg.dirname = path.resolve(cfg.dirname);
	if (cfg.debug) console.log(cfg);
	const app = Fastify({
		logger: cfg.debug,
	});

	const { ensureSafe, wrap } = createFsHandler(cfg.dirname);

	app.register(cors, {
		origin: "*",
		methods: ["GET", "POST", "OPTIONS"],
	});

	app.register(fastifyStatic, {
		root: cfg.dirname,
		prefix: "/",
		dotfiles: "allow",
		maxAge: 0,
	});

	// index.html
	app.get("/", async (req, reply) => reply.redirect("/index.html"));

	app.get(
		"/createDir",
		wrap(async ({ dir }: { dir: string }) => {
			const full = ensureSafe(dir);
			await fs.mkdir(full, { recursive: true });
			return true;
		})
	);

	app.get(
		"/removeDir",
		wrap(async ({ dir }: { dir: string }) => {
			const full = ensureSafe(dir);
			const stat = await fs.stat(full);
			if (!stat.isDirectory()) throw new Error(`${full} 不是文件夹`);
			await fs.rm(full, { recursive: true, force: true });
			return true;
		})
	);

	app.get(
		"/readFile",
		wrap(async ({ fileName }: { fileName: string }) => {
			const full = ensureSafe(fileName);
			const data = await fs.readFile(full);
			return [...new Uint8Array(data)];
		})
	);

	app.get(
		"/readFileAsText",
		wrap(async ({ fileName }: { fileName: string }) => {
			const full = ensureSafe(fileName);
			return await fs.readFile(full, "utf-8");
		})
	);

	app.post(
		"/writeFile",
		{
			bodyLimit: 10 * 1024 * 1024 * 1024,
		},
		wrap(async ({ path: p, data }: { path: string; data: number[] }) => {
			const full = ensureSafe(p);
			await fs.mkdir(path.dirname(full), { recursive: true });
			await fs.writeFile(full, Buffer.from(data));
			return true;
		})
	);

	app.get(
		"/removeFile",
		wrap(async ({ fileName }: { fileName: string }) => {
			const full = ensureSafe(fileName);
			const stat = await fs.stat(full);
			if (stat.isDirectory()) throw new Error("不能删除文件夹");
			await fs.unlink(full);
			return true;
		})
	);

	app.get(
		"/getFileList",
		wrap(async ({ dir }: { dir: string }) => {
			const full = ensureSafe(dir);
			const stat = await fs.stat(full);
			if (stat.isFile()) throw new Error("路径不是文件夹");

			const entries = await fs.readdir(full);
			const files: string[] = [];
			const folders: string[] = [];

			await Promise.all(
				entries.map(async entry => {
					if (entry.startsWith(".") || entry.startsWith("_")) return;
					const s = await fs.stat(path.join(full, entry));
					s.isDirectory() ? folders.push(entry) : files.push(entry);
				})
			);

			return { folders, files };
		})
	);

	app.get(
		"/checkFile",
		wrap(async ({ fileName }: { fileName: string }) => {
			const full = ensureSafe(fileName);
			try {
				const stat = await fs.stat(full);
				if (stat.isFile()) return "file";
				else return "directory";
			} catch {
				return {};
			}
		})
	);

	app.get(
		"/checkDir",
		wrap(async ({ dir }: { dir: string }) => {
			const full = ensureSafe(dir);
			try {
				const stat = await fs.stat(full);
				if (stat.isFile()) return "file";
				else return "directory";
			} catch {
				return {};
			}
		})
	);

	// 数据目录（仓库 data/ 下的 JSON）：与上面基于 dirname 的接口互相独立，权限更窄
	if (cfg.dataDir) {
		const { root: dataRoot, ensureSafeData, ensureSafeDir } = createDataHandler(cfg.dataDir);

		app.get(
			"/listDataFiles",
			wrap(async ({ dir }: { dir?: string }) => {
				const full = ensureSafeDir(dir);
				const stat = await fs.stat(full).catch(() => null);
				if (!stat) return { folders: [], files: [] };
				if (stat.isFile()) throw new Error("路径不是文件夹");
				const entries = await fs.readdir(full);
				const files: string[] = [];
				const folders: string[] = [];
				await Promise.all(
					entries.map(async entry => {
						const s = await fs.stat(path.join(full, entry));
						s.isDirectory() ? folders.push(entry) : files.push(entry);
					})
				);
				return { folders, files };
			})
		);

		app.get(
			"/readDataFile",
			wrap(async ({ fileName }: { fileName: string }) => {
				return await fs.readFile(ensureSafeData(fileName), "utf-8");
			})
		);

		app.post(
			"/writeDataFile",
			{
				bodyLimit: 10 * 1024 * 1024,
			},
			wrap(async ({ path: p, data }: { path: string; data: number[] }) => {
				const full = ensureSafeData(p);
				if (!Array.isArray(data) || data.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
					throw new Error("data 必须是 0-255 的整数数组");
				}
				await fs.mkdir(path.dirname(full), { recursive: true });
				// 先写临时文件再改名，避免写到一半崩溃把 JSON 写坏
				const temp = `${full}.tmp`;
				await fs.writeFile(temp, Buffer.from(data));
				await fs.rename(temp, full);
				return true;
			})
		);

		console.log(`Data directory: ${dataRoot}`);
	}

	app.setNotFoundHandler((req, reply) => {
		reply.code(404).send("Sorry can't find that!");
	});

	app.setErrorHandler((err, req, reply) => {
		reply.send(failedJson(400, String(err)));
	});

	const callback = () => {
		console.log(`Server listening on port ${cfg.port}`);
		if (!cfg.server && !cfg.debug) exec(`start http://localhost:${cfg.port}/`);
	};

	// if (config.https) {
	// 	const SSLOptions = {
	// 		key: fs.readFileSync(path.join(config.dirname, "localhost.decrypted.key")),
	// 		cert: fs.readFileSync(path.join(config.dirname, "localhost.crt")),
	// 	};
	// 	const httpsServer = https.createServer(SSLOptions, app);
	// 	// 会提示NET::ERR_CERT_AUTHORITY_INVALID
	// 	// 但浏览器还是可以访问的
	// 	// todo: 解决sw注册问题
	// 	httpsServer.listen(config.port, callback);
	// } else {
	// 	app.listen(config.port, callback);
	// }
	app.listen({ port: cfg.port }, callback);

	return app;
}
