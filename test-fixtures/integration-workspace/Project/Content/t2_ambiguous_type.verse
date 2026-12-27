# Playbook T2: two imported modules declare the same type name, so the quick fix
# must write the qualified name instead of an import that is already there.

using { /UnrealEngine.com/Temporary/SpatialMath }
using { /Verse.org/SpatialMath }

t2_ambiguous := class:
    var Position:vector3 = vector3{}
