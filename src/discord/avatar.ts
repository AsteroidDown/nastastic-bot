import { createHash } from "node:crypto";
import { open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

// Keep a receipt on the persistent alerts mount so ordinary restarts don't
// re-upload the same image or undo a later manual avatar change.
export async function applyAvatar(user: { id: string; setAvatar(image: Buffer): Promise<unknown> }, directory: string) {
  const image = await readFile("avatar.png");
  const version = createHash("sha256").update(image).digest("hex");
  const receipt = join(directory, `.avatar-${user.id}-${version}`);
  try {
    const file = await open(receipt, "wx", 0o600);
    await file.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  try {
    await user.setAvatar(image);
    console.log("NAStastic Discord avatar updated.");
  } catch (error) {
    await unlink(receipt);
    throw error;
  }
}
