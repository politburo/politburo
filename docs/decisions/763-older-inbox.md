# What does an older combined inbox link open? (#763)

Keep an existing unsegmented Older link in the combined list because its boundaries were issued for that view. When the last boundary falls out of scope, carry only `combined=1` through checked navigation and refresh so removed names stay out of the page and the remaining rows still belong to both views. A fresh visit starts in To deal with, and choosing either view keeps the filters while dropping the old boundaries and selection.

Decided by the team lead for [#763](https://github.com/politburo/politburo/issues/763), 2 Jan 2027 UTC.
