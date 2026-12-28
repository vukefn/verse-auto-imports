# T4: path conversion CodeLens.
# projectVersePath for this project: /vukefn@fortnite.com/VerseAutoImports
#
# Case A (direct Content child, implicit folder module):
#   Gadgets.Tools -> /vukefn@fortnite.com/VerseAutoImports/Gadgets/Tools
# Case B: Combat/Weapons exists under BOTH Systems/ and Features/, and neither
#   is visible by this name from Scripts/. The conversion shows the compiler's
#   error and changes nothing.
# Case C (explicit module declarations in files): Economy := module with
#   nested Shop := module is declared in Systems/economy_a.verse AND
#   Features/economy_b.verse. The outcome is the one of case B.
#
# Steps: hover each import line, use the conversion CodeLens, then run the
# "convert all" lens.

using { Gadgets.Tools }
using { Combat.Weapons }
using { Economy.Shop }

t4_consumer := class:
    Tag:string = "t4"
