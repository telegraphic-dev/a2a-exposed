import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeJpeg, decodePicture } from "../src/picture-decode.ts";

/** 48×32 made with Pillow: red, blue / light grey, green. */
const PICTURES: Record<string, string> = {
	"baseline 4:2:0": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAgADADASIAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAAAAkGB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAXAQEAAwAAAAAAAAAAAAAAAAAIBQYH/8QAIBEBAAADCQAAAAAAAAAAAAAAAAeDwwQGQkNERYGCwv/aAAwDAQACEQMRAD8A4IAz84Bl2oZchIS66XUGyMm3zaYAQg2rnABu0URcWjRcR1sw8qHenJ7eQBGqG//Z",
	"baseline 4:4:4 with restarts": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAgADADAREAAhEBAxEB/8QAGAAAAwEBAAAAAAAAAAAAAAAAAAcJBgj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAGAEBAQEBAQAAAAAAAAAAAAAAAAcIBgn/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/90ABAAC/9oADAMBAAIRAxEAPwBCJ+3AAf/QQiftwMu9CHm0/9HlxshOgD//0kIn7cAB/9NCJ+3Ay70IebT/1OXGyE6AP//VpWAB/9alYIuOcQd//9dDucQcA//QpWAB/9GlYIuOcQd//9JDucQcA//Z",
	"progressive 4:2:0": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wgARCAAgADADASIAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAAAAgFBv/EABcBAQADAAAAAAAAAAAAAAAAAAcEBQb/2gAMAwEAAhADEAAAAeBGfcGXqZaEaghG1zgb0aLrRi6NQhGof//EABQQAQAAAAAAAAAAAAAAAAAAAED/2gAIAQEAAQUCR//EAB0RAAECBwAAAAAAAAAAAAAAABAABQZCRIGCwcL/2gAIAQMBAT8BUZU+XJdJL6H/xAAbEQABBAMAAAAAAAAAAAAAAAAQAAMGQUOCwv/aAAgBAgEBPwFRLPr0XqH/xAAUEAEAAAAAAAAAAAAAAAAAAABA/9oACAEBAAY/Akf/xAAUEAEAAAAAAAAAAAAAAAAAAABA/9oACAEBAAE/IUf/2gAMAwEAAgADAAAAEPPffKgv/8QAFBEBAAAAAAAAAAAAAAAAAAAAIP/aAAgBAwEBPxBFH//EABYRAAMAAAAAAAAAAAAAAAAAABAgwf/aAAgBAgEBPxBAoP/EABQQAQAAAAAAAAAAAAAAAAAAAED/2gAIAQEAAT8QR//Z",
	"progressive 4:2:2": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wgARCAAgADADASEAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAAAAgFBv/EABgBAQADAQAAAAAAAAAAAAAAAAcEBQYI/9oADAMBAAIQAxAAAAHgWfcGWhGohG2o576TZaEaiEbXOG9Gi6NQkahtFZbxF0ahI1D/AP/EABQQAQAAAAAAAAAAAAAAAAAAAED/2gAIAQEAAQUCR//EAB0RAAEDBQEAAAAAAAAAAAAAABAFBkJEgYLBwgD/2gAIAQMBAT8B88qfLkvKny5KpC+iqQvof//EABsRAAEFAQEAAAAAAAAAAAAAABADBkFDgsIA/9oACAECAQE/AfNK/PRaV+eitBWgf//EABQQAQAAAAAAAAAAAAAAAAAAAED/2gAIAQEABj8CR//EABQQAQAAAAAAAAAAAAAAAAAAAED/2gAIAQEAAT8hR//aAAwDAQACAAMAAAAQzdzdyiyi/8QAFBEBAAAAAAAAAAAAAAAAAAAAMP/aAAgBAwEBPxBCKI//xAAWEQEBAQAAAAAAAAAAAAAAAAAQwSD/2gAIAQIBAT8Q2AUaH//EABQQAQAAAAAAAAAAAAAAAAAAAED/2gAIAQEAAT8QR//Z",
	"PNG RGB": "iVBORw0KGgoAAAANSUhEUgAAADAAAAAgCAIAAADbtmxLAAAAWElEQVR4nO3QMRHAIBQEUUAIVYqISY0mZCAncr6ESNjmihT7BNzsXH/n3RLWPJGdEVkJMogYRAwiBhGDiEHEINKrKjJ07Sey87uHDCIGEYOIQcQgYhAxiHyfIAYpTXwsKwAAAABJRU5ErkJggg==",
	"PNG palette": "iVBORw0KGgoAAAANSUhEUgAAADAAAAAgAgMAAAApuhOPAAAADFBMVEXw8PAUeDwePMjIHiiZDcRRAAAAJElEQVR4nGP8z8DAwMCwmoGBgYGBiQEJDE0OI4QKHSTOoZgDACZOAj6qNVN7AAAAAElFTkSuQmCC",
};
const GREY_JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wAALCAAgADABAREA/8QAFwABAQEBAAAAAAAAAAAAAAAAAAkGB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8A4IDLg1AMuC5wIuAtGCLgP//Z";
/** The green quarter is transparent. */
const RGBA_PNG = "iVBORw0KGgoAAAANSUhEUgAAADAAAAAgCAYAAABU1PscAAAAXklEQVR4nO3XQQ3AMAzF0GYIgqDnIhq+whmcMFhRZNYkPwBfsnJKPHO9o9E9d+f8uFrXP2AAzQCaATQDaAbQDKAZQIuqav0HMjM6939/AQNoBtAMoBlAM4BmAM0A2gFHyAdgb9xgNwAAAABJRU5ErkJggg==";

const bytes = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const at = (p: { width: number; rgb: Uint8Array }, x: number, y: number) => [...p.rgb.subarray((y * p.width + x) * 3, (y * p.width + x) * 3 + 3)];
const near = (got: number[], want: number[], what: string) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= 6), `${what}: ${got} is not ${want}`);

test("card pictures decode: baseline and progressive JPEG, RGB and palette PNG", async () => {
	for (const [name, data] of Object.entries(PICTURES)) {
		const p = await decodePicture(bytes(data));
		assert.deepEqual([p.width, p.height, p.rgb.length], [48, 32, 48 * 32 * 3], name);
		near(at(p, 8, 6), [200, 30, 40], name); near(at(p, 40, 6), [30, 60, 200], name);
		near(at(p, 8, 26), [240, 240, 240], name); near(at(p, 40, 26), [20, 120, 60], name);
	}
	const grey = at(decodeJpeg(bytes(GREY_JPEG)), 8, 26);
	near(grey, [240, 240, 240], "grey");
	const clear = await decodePicture(bytes(RGBA_PNG));
	assert.deepEqual([at(clear, 8, 6), at(clear, 40, 26)], [[200, 30, 40], [255, 255, 255]], "transparent pixels become white");
});

test("broken card pictures throw or end; they never hang", async () => {
	await assert.rejects(decodePicture(new Uint8Array()));
	await assert.rejects(decodePicture(bytes(Buffer.from("<svg/>").toString("base64"))));
	for (const data of Object.values(PICTURES)) {
		const whole = bytes(data);
		for (let cut = 1; cut < whole.length; cut += 7) await decodePicture(whole.slice(0, cut)).catch((e) => assert.ok(e instanceof Error));
		for (let i = 2; i < whole.length; i += 5) {
			const bad = whole.slice();
			bad[i] ^= 0xff;
			await decodePicture(bad).then((p) => assert.equal(p.rgb.length, p.width * p.height * 3), (e) => assert.ok(e instanceof Error));
		}
	}
	const jpeg = bytes(PICTURES["baseline 4:2:0"]), sof = jpeg.findIndex((b, i) => b === 0xff && jpeg[i + 1] === 0xc0);
	const huge = jpeg.slice();
	huge[sof + 5] = 0xff; // height 65,000
	assert.throws(() => decodeJpeg(huge), /unsupported picture size/);
	const arithmetic = jpeg.slice();
	arithmetic[sof + 1] = 0xc9;
	assert.throws(() => decodeJpeg(arithmetic), /unsupported JPEG/);
});
