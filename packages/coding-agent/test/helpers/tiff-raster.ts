/** A 2×1 classic grayscale TIFF with an uncompressed black and white strip. */
export function tiffRaster(littleEndian: boolean): Buffer {
	const pixelOffset = 8 + 2 + 9 * 12 + 4;
	const bytes = Buffer.alloc(pixelOffset + 2);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	bytes.write(littleEndian ? "II" : "MM");
	view.setUint16(2, 42, littleEndian);
	view.setUint32(4, 8, littleEndian);
	const tags = [
		[256, 4, 2], // Width
		[257, 4, 1], // Height
		[258, 3, 8], // Bits per sample
		[259, 3, 1], // No compression
		[262, 3, 1], // Black is zero
		[273, 4, pixelOffset], // Strip offset
		[277, 3, 1], // Samples per pixel
		[278, 4, 1], // Rows per strip
		[279, 4, 2], // Strip byte count
	] as const;
	view.setUint16(8, tags.length, littleEndian);
	for (const [index, [tag, type, value]] of tags.entries()) {
		const offset = 10 + index * 12;
		view.setUint16(offset, tag, littleEndian);
		view.setUint16(offset + 2, type, littleEndian);
		view.setUint32(offset + 4, 1, littleEndian);
		if (type === 3) view.setUint16(offset + 8, value, littleEndian);
		else view.setUint32(offset + 8, value, littleEndian);
	}
	bytes.set([0, 255], pixelOffset);
	return bytes;
}
