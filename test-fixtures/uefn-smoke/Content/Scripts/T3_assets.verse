# T3: asset reference handling against the live compiler.
# Requires PLAYBOOK Phase A (assets created in UEFN) to be complete.
#
# Expected for each unqualified asset reference below: the compiler reports an
# unknown identifier and suggests the qualified name (e.g. Folder1.image2).
# The extension must NEVER produce an import that includes the asset name
# itself (e.g. "using { Folder1.image2 }" is wrong; "using { Folder1 }" is
# acceptable). Record the exact error text and what the extension did.
#
# The extractor drops the last segment of the suggestion, which is the asset.

t3_probe := class:
    # texture instance one folder deep (Folder1/image2)
    GetImage():texture = image2

    # texture instance two folders deep (Folder1/InnerFolder/image3)
    GetInnerImage():texture = image3

# Materials are the only asset type generating a CLASS whose fields matter.
# The Verse name is the asset's own name (TestMaterial - no _material
# suffix, contrary to the Epic doc example). Expected: compiler suggests
# Materials.TestMaterial; extension imports using { Materials }, never
# using { Materials.TestMaterial }.
t3_material_probe := class:
    var MaybeMaterial:?TestMaterial = false
