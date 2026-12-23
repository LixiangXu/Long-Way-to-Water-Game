// Makes the download smaller: the game's two big files are also stored as
// index.wasm.packed and index.pck.packed, squeezed with Brotli, which GitHub
// Pages can't send and most browsers can't open from a script. This opens them.
//
// The same file runs in two places:
//  - in the page, where it answers Godot's request for a big file;
//  - in a worker (a second thread), where the unpacking happens while the
//    download is still running, so the page never freezes.
// If anything goes wrong, the plain file is loaded instead.
//
// Made by tools/build_web.sh. The format is Brotli (RFC 7932) in pieces:
// "PACK", number of pieces, full size, packed size of each piece, the pieces.
'use strict';

const IN_WORKER = typeof document === 'undefined';

// ---------------------------------------------------------------- the page

if (!IN_WORKER) {
	const plainFetch = window.fetch.bind(window);
	const here = document.currentScript.src;
	const TYPES = { wasm: 'application/wasm', pck: 'application/octet-stream' };

	// The plain file, without the part that has already been handed over.
	const plainRest = async (file, skip, controller) => {
		const response = await plainFetch(file);
		if (!response.ok) {
			throw new Error(`Failed loading file '${file}'`);
		}
		const reader = response.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			if (skip >= value.length) {
				skip -= value.length;
			} else {
				controller.enqueue(value.subarray(skip));
				skip = 0;
			}
		}
		controller.close();
	};

	const unpacked = (file, type) => new Promise((resolve, reject) => {
		const worker = new Worker(here);
		let controller = null;
		let given = 0;
		let over = false;
		const body = new ReadableStream({ start: (c) => { controller = c; } });
		const giveUp = (why) => {
			if (over) {
				return;
			}
			over = true;
			worker.terminate();
			console.warn(`${file}: loading the plain file, because: ${why}`);
			if (given === 0) {
				reject(new Error(why));
			} else {
				plainRest(file, given, controller).catch((e) => controller.error(e));
			}
		};
		worker.onerror = (e) => giveUp(e.message || 'the worker did not start');
		worker.onmessage = ({ data }) => {
			if (over) {
				return;
			}
			if (data.error) {
				giveUp(data.error);
			} else if (data.done) {
				over = true;
				controller.close();
				worker.terminate();
			} else {
				if (given === 0) {
					resolve(new Response(body, { headers: { 'Content-Type': type } }));
				}
				given += data.piece.length;
				controller.enqueue(data.piece);
			}
		};
		worker.postMessage(new URL(`${file}.packed`, document.baseURI).href);
	});

	// The parts of places. GitHub zips them and the browser unzips them, but the
	// headers still describe the zipped file: Godot would unzip once more and
	// stop at the zipped length. So hand over the bytes with honest headers.
	const wholePart = async (what, options) => {
		const response = await plainFetch(what, options);
		if (!response.ok) {
			return response;
		}
		const bytes = await response.arrayBuffer();
		return new Response(bytes, { status: 200, headers: {
			'Content-Type': 'application/octet-stream',
			'Content-Length': String(bytes.byteLength),
		} });
	};

	window.fetch = (what, options) => {
		if (typeof what === 'string' && /\/parts\/\w+\.pck(\?|$)/.test(what)) {
			return wholePart(what, options);
		}
		const type = typeof what === 'string' && /^index\.(wasm|pck)$/.test(what) ? TYPES[what.split('.')[1]] : null;
		if (type === null) {
			return plainFetch(what, options);
		}
		return unpacked(what, type).catch(() => plainFetch(what, options));
	};
}

// -------------------------------------------------------------- the worker

// Opens a Brotli stream that arrives in pieces ending on whole bytes. `words`
// is unpack.bin: Brotli's built-in word list with its tables.
function makeUnpacker(size, words) {
	const INSERT_EXTRA = [0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 12, 14, 24];
	const COPY_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 24];
	const BLOCK_EXTRA = [2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 7, 8, 9, 10, 11, 12, 13, 24];
	const bases = (extra, start) => {
		const result = new Int32Array(extra.length);
		extra.forEach((bits, i) => { result[i] = start; start += 2 ** bits; });
		return result;
	};
	const INSERT_BASE = bases(INSERT_EXTRA, 0);
	const COPY_BASE = bases(COPY_EXTRA, 2);
	const BLOCK_BASE = bases(BLOCK_EXTRA, 1);
	const INSERT_CELL = [0, 0, 0, 0, 8, 8, 0, 16, 8, 16, 16];
	const COPY_CELL = [0, 8, 0, 8, 0, 8, 16, 0, 16, 8, 16];
	const LENGTH_ORDER = [1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15];
	const ROOT = 8;
	const TABLE = 1080;

	// unpack.bin: context table, bits per word length, transforms, word list.
	const CONTEXT = words.subarray(0, 2048);
	const WORD_BITS = words.subarray(2048, 2080);
	const view = new DataView(words.buffer, words.byteOffset);
	const transformCount = view.getUint16(2080, true);
	const affixSize = view.getUint16(2082, true);
	const TRANSFORMS = words.subarray(2084, 2084 + transformCount * 3);
	const affixMap = 2084 + transformCount * 3;
	const affixCount = view.getUint16(affixMap, true);
	const AFFIXES = affixMap + 2 + affixCount * 2;
	const WORDS = AFFIXES + affixSize;
	const WORD_START = new Int32Array(33);
	for (let i = 0; i < 32; i++) {
		WORD_START[i + 1] = WORD_START[i] + (WORD_BITS[i] ? i << WORD_BITS[i] : 0);
	}

	const out = new Uint8Array(size);
	let op = 0;
	let windowSize = 0;
	let last = false;
	const ring = [16, 15, 11, 4];
	let ringAt = 3;

	// Bits are taken from the low end of `acc`, refilled 16 at a time.
	let data = null;
	let at = 0;
	let acc = 0;
	let used = 0;

	function fill() {
		if (used >= 16) {
			acc = ((data[at] | (data[at + 1] << 8)) << 16) | (acc >>> 16);
			at += 2;
			used -= 16;
		}
	}

	function bits(n) {
		if (n > 16) {
			const low = bits(16);
			return low | (bits(n - 16) << 16);
		}
		fill();
		const value = (acc >>> used) & ((1 << n) - 1);
		used += n;
		return value;
	}

	const bytePosition = () => at - 4 + ((used + 7) >> 3);

	function seek(position) {
		at = position;
		used = 32;
		fill();
		fill();
	}

	function symbol(table, start) {
		fill();
		const w = acc >>> used;
		let entry = start + (w & 255);
		let e = table[entry];
		if ((e >>> 16) > ROOT) {
			entry += (e & 0xffff) + ((w >>> ROOT) & ((1 << ((e >>> 16) - ROOT)) - 1));
			e = table[entry];
			used += ROOT;
		}
		used += e >>> 16;
		return e & 0xffff;
	}

	const sorted = new Uint16Array(1200);

	function build(table, start, root, lengths, n) {
		const count = new Int32Array(17);
		const offset = new Int32Array(17);
		for (let i = 0; i < n; i++) {
			count[lengths[i]]++;
		}
		count[0] = 0;
		for (let i = 1; i < 16; i++) {
			offset[i + 1] = offset[i] + count[i];
		}
		const total = offset[16];
		for (let i = 0; i < n; i++) {
			if (lengths[i]) {
				sorted[offset[lengths[i]]++] = i;
			}
		}
		if (total === 1) {
			table.fill(sorted[0], start, start + (1 << root));
			return;
		}
		const nextKey = (key, len) => {
			let step = 1 << (len - 1);
			while (key & step) {
				step >>= 1;
			}
			return (key & (step - 1)) + step;
		};
		let key = 0;
		let from = 0;
		const rootSize = 1 << root;
		for (let len = 1; len <= root; len++) {
			for (; count[len] > 0; count[len]--) {
				const e = (len << 16) | sorted[from++];
				for (let i = key; i < rootSize; i += 1 << len) {
					table[start + i] = e;
				}
				key = nextKey(key, len);
			}
		}
		let low = -1;
		let sub = start;
		let subSize = rootSize;
		for (let len = root + 1; len < 16; len++) {
			for (; count[len] > 0; count[len]--) {
				if ((key & (rootSize - 1)) !== low) {
					sub += subSize;
					let wide = len;
					let left = 1 << (len - root);
					while (wide < 15) {
						left -= count[wide];
						if (left <= 0) {
							break;
						}
						wide++;
						left <<= 1;
					}
					subSize = 1 << (wide - root);
					low = key & (rootSize - 1);
					table[start + low] = (wide << 16) | (sub - start - low);
				}
				const e = ((len - root) << 16) | sorted[from++];
				for (let i = key >> root; i < subSize; i += 1 << (len - root)) {
					table[sub + i] = e;
				}
				key = nextKey(key, len);
			}
		}
	}

	function readCode(alphabet, table, start) {
		const lengths = new Uint8Array(alphabet);
		const skip = bits(2);
		if (skip === 1) {
			let wide = 0;
			while ((alphabet - 1) >> wide) {
				wide++;
			}
			const n = bits(2) + 1;
			const s = [];
			for (let i = 0; i < n; i++) {
				s.push(bits(wide));
				if (s[i] >= alphabet) {
					throw new Error('bad symbol');
				}
			}
			const shape = [[1], [1, 1], [1, 2, 2], [2, 2, 2, 2], [1, 2, 3, 3]][n === 4 ? 3 + bits(1) : n - 1];
			s.forEach((value, i) => { lengths[value] = shape[i]; });
		} else {
			const small = new Uint8Array(18);
			let space = 32;
			let codes = 0;
			for (let i = skip; i < 18 && space > 0; i++) {
				fill();
				const p = (acc >>> used) & 15;
				// The fixed code for these lengths, by its lowest four bits.
				const value = [0, 4, 3, 2, 0, 4, 3, 1, 0, 4, 3, 2, 0, 4, 3, 5][p];
				used += [2, 2, 2, 3, 2, 2, 2, 4, 2, 2, 2, 3, 2, 2, 2, 4][p];
				small[LENGTH_ORDER[i]] = value;
				if (value) {
					space -= 32 >> value;
					codes++;
				}
			}
			if (codes !== 1 && space !== 0) {
				throw new Error('bad code lengths');
			}
			const smallTable = new Int32Array(32);
			build(smallTable, 0, 5, small, 18);
			let i = 0;
			let before = 8;
			let repeat = 0;
			let repeated = 0;
			space = 32768;
			while (i < alphabet && space > 0) {
				fill();
				const e = smallTable[(acc >>> used) & 31];
				used += e >>> 16;
				const code = e & 0xffff;
				if (code < 16) {
					repeat = 0;
					lengths[i++] = code;
					if (code) {
						before = code;
						space -= 32768 >> code;
					}
				} else {
					const extra = code - 14;
					const value = code === 16 ? before : 0;
					if (repeated !== value) {
						repeat = 0;
						repeated = value;
					}
					const old = repeat;
					if (repeat > 0) {
						repeat = (repeat - 2) << extra;
					}
					repeat += bits(extra) + 3;
					const more = repeat - old;
					if (i + more > alphabet) {
						throw new Error('bad repeat');
					}
					lengths.fill(value, i, i + more);
					i += more;
					if (value) {
						space -= more << (15 - value);
					}
				}
			}
			if (space !== 0) {
				throw new Error('bad code');
			}
		}
		build(table, start, ROOT, lengths, alphabet);
	}

	function count256() {
		if (!bits(1)) {
			return 1;
		}
		const n = bits(3);
		return (1 << n) + bits(n) + 1;
	}

	function contextMap(length) {
		const map = new Uint8Array(length);
		const trees = count256();
		if (trees > 1) {
			const runs = bits(1) ? bits(4) + 1 : 0;
			const table = new Int32Array(TABLE);
			readCode(trees + runs, table, 0);
			for (let i = 0; i < length;) {
				const code = symbol(table, 0);
				if (code === 0) {
					i++;
				} else if (code <= runs) {
					i += (1 << code) + bits(code);
					if (i > length) {
						throw new Error('bad context map');
					}
				} else {
					map[i++] = code - runs;
				}
			}
			if (bits(1)) {
				// Move-to-front.
				const list = Array.from({ length: 256 }, (_, i) => i);
				for (let i = 0; i < length; i++) {
					const value = list[map[i]];
					if (map[i]) {
						list.splice(map[i], 1);
						list.unshift(value);
					}
					map[i] = value;
				}
			}
		}
		return { map, trees };
	}

	function codeGroup(n, alphabet) {
		const table = new Int32Array(n * TABLE);
		for (let i = 0; i < n; i++) {
			readCode(alphabet, table, i * TABLE);
		}
		return table;
	}

	// Blocks of one kind: which type is current, and how much of it is left.
	function blocks() {
		const b = { types: count256(), type: 0, before: 1, left: 1 << 28, typeCode: null, lengthCode: null };
		if (b.types > 1) {
			b.typeCode = new Int32Array(TABLE);
			b.lengthCode = new Int32Array(TABLE);
			readCode(b.types + 2, b.typeCode, 0);
			readCode(26, b.lengthCode, 0);
			b.left = blockLength(b);
		}
		return b;
	}

	function blockLength(b) {
		const code = symbol(b.lengthCode, 0);
		return BLOCK_BASE[code] + bits(BLOCK_EXTRA[code]);
	}

	function nextBlock(b) {
		const code = symbol(b.typeCode, 0);
		let type = code === 0 ? b.before : code === 1 ? b.type + 1 : code - 2;
		if (type >= b.types) {
			type -= b.types;
		}
		b.before = b.type;
		b.type = type;
		b.left = blockLength(b);
	}

	// A word from the built-in list, with small changes such as a capital.
	function word(length, id) {
		const wide = WORD_BITS[length];
		const change = id >>> wide;
		if (!wide || change >= transformCount) {
			throw new Error('bad word');
		}
		const from = WORDS + WORD_START[length] + (id & ((1 << wide) - 1)) * length;
		const start = op;
		const affix = (n) => {
			const p = AFFIXES + view.getUint16(affixMap + 2 + n * 2, true);
			for (let i = 1; i <= words[p]; i++) {
				out[op++] = words[p + i];
			}
		};
		affix(TRANSFORMS[change * 3]);
		const kind = TRANSFORMS[change * 3 + 1];
		const first = kind >= 12 ? kind - 11 : 0;
		const end = kind <= 9 ? length - kind : length;
		let p = op;
		for (let i = first; i < end; i++) {
			out[op++] = words[from + i];
		}
		if (kind === 10 || kind === 11) {
			const stop = op;
			do {
				if (out[p] < 0xc0) {
					if (out[p] >= 97 && out[p] <= 122) {
						out[p] ^= 32;
					}
					p += 1;
				} else if (out[p] < 0xe0) {
					out[p + 1] ^= 32;
					p += 2;
				} else {
					out[p + 2] ^= 5;
					p += 3;
				}
			} while (kind === 11 && p < stop);
		}
		affix(TRANSFORMS[change * 3 + 2]);
		return op - start;
	}

	function metaBlock() {
		last = bits(1) === 1;
		if (last && bits(1)) {
			return;
		}
		const nibbles = bits(2) + 4;
		if (nibbles === 7) {
			if (bits(1)) {
				throw new Error('bad block');
			}
			const n = bits(2);
			const skip = n ? bits(n * 8) + 1 : 0;
			seek(bytePosition() + skip);
			return;
		}
		const end = op + bits(nibbles * 4) + 1;
		if (end > size) {
			throw new Error('too long');
		}
		if (!last && bits(1)) {
			const from = bytePosition();
			out.set(data.subarray(from, from + end - op), op);
			seek(from + end - op);
			op = end;
			return;
		}
		const lits = blocks();
		const cmds = blocks();
		const dists = blocks();
		const postfix = bits(2);
		const direct = bits(4) << postfix;
		const modes = new Uint8Array(lits.types);
		for (let i = 0; i < lits.types; i++) {
			modes[i] = bits(2);
		}
		const litMap = contextMap(lits.types << 6);
		const distMap = contextMap(dists.types << 2);
		const litCodes = codeGroup(litMap.trees, 256);
		const cmdCodes = codeGroup(cmds.types, 704);
		const distCodes = codeGroup(distMap.trees, 16 + direct + (48 << postfix));
		let mode = modes[0] << 9;
		let slice = 0;

		while (op < end) {
			if (cmds.left === 0) {
				nextBlock(cmds);
			}
			cmds.left--;
			const command = symbol(cmdCodes, cmds.type * TABLE);
			const cell = command >> 6;
			const insertCode = INSERT_CELL[cell] + ((command >> 3) & 7);
			const copyCode = COPY_CELL[cell] + (command & 7);
			let insert = INSERT_BASE[insertCode] + bits(INSERT_EXTRA[insertCode]);
			const copy = COPY_BASE[copyCode] + bits(COPY_EXTRA[copyCode]);
			if (op + insert > end) {
				throw new Error('too many letters');
			}
			let p1 = op > 0 ? out[op - 1] : 0;
			let p2 = op > 1 ? out[op - 2] : 0;
			while (insert > 0) {
				if (lits.left === 0) {
					nextBlock(lits);
					mode = modes[lits.type] << 9;
					slice = lits.type << 6;
				}
				let run = insert < lits.left ? insert : lits.left;
				insert -= run;
				lits.left -= run;
				for (; run > 0; run--) {
					const tree = litMap.map[slice + (CONTEXT[mode + p1] | CONTEXT[mode + 256 + p2])];
					p2 = p1;
					// The same as symbol(), written out because it runs most.
					if (used >= 16) {
						acc = ((data[at] | (data[at + 1] << 8)) << 16) | (acc >>> 16);
						at += 2;
						used -= 16;
					}
					const w = acc >>> used;
					let entry = tree * TABLE + (w & 255);
					let e = litCodes[entry];
					if ((e >>> 16) > ROOT) {
						entry += (e & 0xffff) + ((w >>> ROOT) & ((1 << ((e >>> 16) - ROOT)) - 1));
						e = litCodes[entry];
						used += ROOT;
					}
					used += e >>> 16;
					p1 = e & 0xff;
					out[op++] = p1;
				}
			}
			if (op >= end) {
				break;
			}
			let code = 0;
			if (command >= 128) {
				if (dists.left === 0) {
					nextBlock(dists);
				}
				dists.left--;
				code = symbol(distCodes, distMap.map[(dists.type << 2) + (copy > 4 ? 3 : copy - 2)] * TABLE);
			}
			let distance = 0;
			if (code < 4) {
				distance = ring[(ringAt - code) & 3];
			} else if (code < 10) {
				distance = ring[ringAt & 3] + (code & 1 ? 1 : -1) * ((code - 2) >> 1);
			} else if (code < 16) {
				distance = ring[(ringAt - 1) & 3] + (code & 1 ? 1 : -1) * ((code - 8) >> 1);
			} else if (code < 16 + direct) {
				distance = code - 15;
			} else {
				const c = code - direct - 16;
				const n = 1 + (c >> (postfix + 1));
				const offset = ((2 + ((c >> postfix) & 1)) << n) - 4;
				distance = ((offset + bits(n)) << postfix) + (c & ((1 << postfix) - 1)) + direct + 1;
			}
			if (distance <= 0) {
				throw new Error('bad distance');
			}
			const reach = op < windowSize ? op : windowSize;
			if (distance > reach) {
				word(copy, distance - reach - 1);
				if (op > end) {
					throw new Error('word too long');
				}
				continue;
			}
			if (code > 0) {
				ringAt = (ringAt + 1) & 3;
				ring[ringAt] = distance;
			}
			if (op + copy > end) {
				throw new Error('copy too long');
			}
			if (copy > 64 && distance >= copy) {
				out.copyWithin(op, op - distance, op - distance + copy);
				op += copy;
			} else {
				for (let from = op - distance, stop = op + copy; op < stop;) {
					out[op++] = out[from++];
				}
			}
		}
	}

	// Takes the next piece and returns the bytes that came out of it.
	return function open(piece) {
		const before = op;
		data = new Uint8Array(piece.length + 16);
		data.set(piece);
		seek(0);
		if (windowSize === 0) {
			let wide = 16;
			if (bits(1)) {
				const n = bits(3);
				if (n) {
					wide = 17 + n;
				} else {
					const m = bits(3);
					wide = m ? 8 + m : 17;
				}
			}
			windowSize = 2 ** wide - 16;
		}
		while (!last && bytePosition() < piece.length) {
			metaBlock();
		}
		if (bytePosition() > piece.length) {
			throw new Error('piece ended early');
		}
		return out.subarray(before, op);
	};
}

if (IN_WORKER && typeof self !== 'undefined') {
	const load = async (url) => {
		const response = await fetch(url);
		if (!response.ok) {
			throw new Error(`${url} answered ${response.status}`);
		}
		return response;
	};

	self.onmessage = async ({ data: url }) => {
		try {
			const [words, response] = await Promise.all([
				load(new URL('unpack.bin', self.location.href)).then((r) => r.arrayBuffer()),
				load(url),
			]);
			const reader = response.body.getReader();
			// Returns exactly n bytes, waiting for the network when needed.
			let chunk = new Uint8Array(0);
			const take = async (n) => {
				const result = new Uint8Array(n);
				for (let have = 0; have < n;) {
					if (chunk.length === 0) {
						const { done, value } = await reader.read();
						if (done) {
							throw new Error('the download ended early');
						}
						chunk = value;
					}
					const part = chunk.subarray(0, n - have);
					result.set(part, have);
					have += part.length;
					chunk = chunk.subarray(part.length);
				}
				return result;
			};
			const head = new DataView((await take(12)).buffer);
			if (head.getUint32(0) !== 0x5041434b) {
				throw new Error('not a packed file');
			}
			const count = head.getUint32(4, true);
			const size = head.getUint32(8, true);
			const sizes = new DataView((await take(count * 4)).buffer);
			const open = makeUnpacker(size, new Uint8Array(words));
			let total = 0;
			for (let i = 0; i < count; i++) {
				const piece = open(await take(sizes.getUint32(i * 4, true))).slice();
				total += piece.length;
				if (piece.length) {
					self.postMessage({ piece }, [piece.buffer]);
				}
			}
			if (total !== size) {
				throw new Error('the size is wrong');
			}
			self.postMessage({ done: true });
		} catch (e) {
			self.postMessage({ error: String((e && e.message) || e) });
		}
	};
}

if (typeof module !== 'undefined') {
	module.exports = { makeUnpacker };
}
