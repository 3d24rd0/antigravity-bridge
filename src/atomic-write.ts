import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** Atomically replace a file without replacing a final-component symlink. */
export function atomicWrite(file: string, content: string, mode: number): void {
	let target = file;
	try {
		if (fs.lstatSync(file).isSymbolicLink()) target = fs.realpathSync(file);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		// A dangling symlink must not be mistaken for an absent file.
		try { if (fs.lstatSync(file).isSymbolicLink()) throw err; } catch (e) {
			if (e === err || (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
	}
	const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
	let owned = false;
	try {
		const fd = fs.openSync(tmp, "wx", mode);
		owned = true;
		try {
			fs.writeFileSync(fd, content);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmp, target);
		owned = false;
	} finally {
		if (owned) fs.unlinkSync(tmp);
	}
}
