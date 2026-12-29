// ImportHandler is the entry point for import handling: outside this module,
// take it, the converter, the three providers, the wording of a failed edit, the
// SymbolLookup of a pass, readUnchanged around its lookups, isAskingCompiler
// for a hover provider, or ImportFormatter for its static classification.
// ImportSuggestionExtractor and ImportDocumentEditor are the facade's own
// collaborators and have no caller outside it.
export { ImportHandler } from "./ImportHandler";
export { editFailureReason, type EditFailure } from "./EditOutcome";
export { SymbolLookup } from "./SymbolLookup";
export { readUnchanged } from "./readUnchanged";
export { isAskingCompiler } from "./compilerAnswers";
export { ImportFormatter } from "./ImportFormatter";
export { ImportSuggestionExtractor } from "./ImportSuggestionExtractor";
export { ImportDocumentEditor } from "./ImportDocumentEditor";
export { ImportPathConverter, type ConversionReport, type DeclinedConversion, type ImportConversionResult } from "./ImportPathConverter";
export { ImportCodeActionProvider } from "./ImportCodeActionProvider";
export { ImportOrganizeCodeActionProvider } from "./ImportOrganizeCodeActionProvider";
export { ImportCodeLensProvider } from "./ImportCodeLensProvider";
