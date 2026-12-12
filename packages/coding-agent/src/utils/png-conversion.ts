import type { ImageContent } from "@oh-my-pi/pi-ai";
import { decodeTiffToPng } from "@oh-my-pi/pi-natives";

export function hasTiffSignature(bytes: Uint8Array): boolean {
	return (
		bytes.length >= 4 &&
		((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
			(bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
	);
}

/** Converts an image to PNG, rejecting when the runtime cannot decode or encode it. */
export async function convertImageToPng(image: ImageContent): Promise<ImageContent> {
	const bytes = Buffer.from(image.data, "base64");
	const data = hasTiffSignature(bytes)
		? (await decodeTiffToPng(bytes)).toBase64()
		: await new Bun.Image(bytes).png().toBase64();
	return { ...image, data, mimeType: "image/png" };
}
