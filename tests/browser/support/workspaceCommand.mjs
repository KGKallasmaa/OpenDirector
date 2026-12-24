import assert from "node:assert/strict";

/** Send a canvas command after the workspace save queue settles.
 *
 * The test and the browser workspace both write to the same project. Wait for
 * the saved state before reading a revision, and retry only a definite
 * revision_conflict after reading a fresh item revision. Any other issue, or
 * exhausting the bounded attempts, fails immediately.
 */
export async function sendWorkspaceCommand({
  projectId,
  type,
  payload,
  itemId,
  call,
  readProject,
  waitSaveIdle,
  maxAttempts = 4,
  newCommandId = () => crypto.randomUUID(),
}) {
  for (let attempt = 1; ; attempt++) {
    await waitSaveIdle();
    const expectedVersions = [];
    if (itemId) {
      const item = (await readProject()).canvasItems.find((entry) => entry.id === itemId);
      assert.ok(item, `${type} requires existing canvas item ${itemId}`);
      expectedVersions.push({ objectType: "canvas_item", id: item.id, revision: item.revision });
    }
    const receipt = await call(`/api/creation/projects/${projectId}/commands`, {
      commandId: newCommandId(),
      projectId,
      type,
      payload,
      expectedVersions,
    });
    if (receipt.status === "applied") return receipt;
    const issues = receipt.issues ?? [];
    const onlyRevisionConflict =
      issues.length > 0 && issues.every((issue) => issue.code === "revision_conflict");
    if (itemId && onlyRevisionConflict && attempt < maxAttempts) continue;
    assert.equal(receipt.status, "applied", `${type} receipt issues: ${JSON.stringify(receipt.issues)}`);
  }
}
