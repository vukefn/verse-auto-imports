/**
 * Why a document was left unchanged.
 *
 * - `refused`: the extension's own check stopped the edit before it reached
 *   VS Code. Only a bug in the extension causes this.
 * - `rejected`: the document changed in the meantime, or VS Code did not apply
 *   the edit, as for a read-only file.
 */
export type EditFailure = "refused" | "rejected";

/** How an edit ended. `applied` includes a document that needed no change. */
export type EditOutcome = "applied" | EditFailure;

/** The sentence that tells the user why the document was left unchanged. */
export function editFailureReason(failure: EditFailure): string {
    return failure === "refused" ? "The edit failed a safety check in Verse Auto Imports. Please report this bug." : "The document may have changed or be read-only.";
}
