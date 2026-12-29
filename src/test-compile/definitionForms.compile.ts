import { toSource } from "../imports/PresentModules";
import { findEpicServer } from "./epicServer";
import { compileVerse } from "./verseCompiler";
import { PROJECT_VERSE_PATH } from "./verseProject";

/** The compiler's code for a name with two meanings. */
const ERROR_AMBIGUOUS = "3588";

/** Its codes for text that it cannot read, which end the compile of every file. */
const SYNTAX_ERROR = /^31\d\d$/;

/** Files in which `Shop` stands in another form, or in another place, each with the module of the file to look in. */
const FORMS: Record<string, [text: string, module?: string]> = {
    data: ["Shop:int = 1\n"],
    private_data: ["Shop<private>:int = 1\n"],
    function: ["Shop<public>()<transacts>:void = {}\n"],
    extension_method: ["using { /Fortnite.com/Characters }\n(Player:fort_character).Shop<public>():void = {}\n"],
    attribute: ["using { /Verse.org/Simulation }\n@editable Shop<public>:int = 1\n"],
    attribute_with_brackets: ["using { /Verse.org/Native }\n@available { MinUploadedAtFNVersion := 3400 } Shop<public> := class{}\n"],
    attribute_with_nested_brackets: ["using { /UnrealEngine.com/Temporary/UI }\n@editable_slider(float) { MinValue := option { 0.0 } } Shop<public>:float = 1.0\n"],
    after_comment: ["<# note #>Shop<public> := class{}\n"],
    after_semicolon: ["Max<public>:int = 5; Shop<public> := class{}\n"],
    after_braces_and_semicolon: ["c<public> := class {\n    Max<public>:int = 5\n}; Shop<public> := class{}\n"],
    struct_field: ["s<public> := struct { Count<public>:int = 0; Shop<public>:int = 0 }\n"],
    class_field: ["c<public> := class:\n    Count<public>:int = 0; Shop<public>:int = 0\n"],
    local: ["Reset<public>():void = { A := 1; Shop := 2 }\n"],
    enumerator: ["e<public> := enum{Shop, Other}\n"],
    after_open_brackets: ["Prices<public>:[]int = array{\n1, 2}\nShop<public> := class{}\n"],
    wrapped_specifier: [`Shop<scoped{${PROJECT_VERSE_PATH}/wrapped_specifier,\n    ${PROJECT_VERSE_PATH}}> := class{}\n`],
    alias: [`Shop<public> := import(${PROJECT_VERSE_PATH}/Target) # note\n`],
    wrapped_alias: [`Shop<public> := import(\n    ${PROJECT_VERSE_PATH}/Target)\n`],
    alias_on_next_line: [`Shop<public> :=\n    import(${PROJECT_VERSE_PATH}/Target)\n`],
    module_on_next_line: ["Shop<public> :=\n    module:\n        X<public>:int = 1\n"],
    brace_on_next_line: ["Shop<public> := module\n{\nX<public>:int = 1\n}\n"],
    module_without_body: ["Shop<public> := module\n"],
    qualified_name: [`(${PROJECT_VERSE_PATH}/qualified_name/Near:)Shop<public> := class{}\n`],
    indented_file: ["    Shop<public>:int = 1\n"],
    colon_body: ["M<public> := module:\n    X<public>:int = 1\n    Shop<public>:int = 1\n", "M"],
    braced_body: ["M<public> := module { X<public>:int = 1; Shop<public>:int = 1 }\n", "M"],
    dotted_body: ["M<public> := module. X<public>:int = 1; Shop<public>:int = 1\n", "M"],
    dotted_body_from_file: ["M<public> := module. X<public>:int = 1; Shop<public>:int = 1\n"],
    dotted_chain: ["M<public> := module. Inner<public> := module:\n    Shop<public> := class{}\n", "M"],
    class_in_braced_body: ["M<public> := module { c<public> := class:\n    Shop<public>:int = 1\n}\n", "M"],
    comment_before_member: ["M<public> := module:\n    X<public>:int = 1\n<# note #>    Shop<public> := class{}\n", "M"],
    comment_before_member_from_file: ["M<public> := module:\n    X<public>:int = 1\n<# note #>    Shop<public> := class{}\n"],
};

const names = Object.keys(FORMS);
let ambiguous: Set<string>;

beforeAll(async () => {
    const sources: Record<string, string> = { "Target/target.verse": "X<public>:int = 1\n" };
    for (const [name, [text, module]] of Object.entries(FORMS)) {
        const near = `${PROJECT_VERSE_PATH}/${name}/Near${module ? `/${module}` : ""}`;
        sources[`${name}/Near/form.verse`] = text;
        sources[`${name}/Shop/shop.verse`] = "X<public>:int = 1\n";
        sources[`${name}/import.verse`] = `using { ${near} }\nusing { Shop }\n`;
    }
    const { errors } = await compileVerse(findEpicServer(), sources);
    expect(errors.filter(({ code }) => SYNTAX_ERROR.test(String(code)))).toEqual([]);
    ambiguous = new Set(errors.filter(({ code }) => String(code) === ERROR_AMBIGUOUS).map(({ file }) => file.split("/")[0]));
});

it.each(names)("knows as the compiler does whether a module defines a name: %s", (name) => {
    const [text, module] = FORMS[name];
    const source = toSource(text);
    const part = source.get(module ?? "");

    expect(part?.others.has("Shop") || part?.aliases.has("Shop") || source.has(module ? `${module}/Shop` : "Shop")).toBe(ambiguous.has(name));
});
