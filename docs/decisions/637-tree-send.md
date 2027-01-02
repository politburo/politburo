# How does a person write to one recipient from the tree? (#637 part 8)

[Decided by the lead on 2 January 2027](https://github.com/politburo/politburo/issues/637#issuecomment-8297887135).

Write below the latest **With me** conversation for a position. On an older page, follow **Latest** first. Show the full path and session number. The [checked address](637-single-target.md) is the immutable position id with that generation. A replacement needs a new choice. **Write to the position instead** is a separate choice that can reach a later holder, even when nobody holds the position now. A group member has only the session choice.

Start with **Inform**. Offer **Ask for work** only with the corresponding permission. The [single send](637-browser-send.md) checks the person and recipient again and leaves unread mail alone. Warn before sending to a closed workspace. Its messages wait for reopening.

The [draft and recovery rules](../design/web-view.md#when-the-answer-is-lost) also apply here. An earlier session’s unconfirmed text stays separate from the new editor. Its check can read the original answer but cannot send. If no answer was recorded, copy the text and choose again. Without script, correction and retry forms keep the fields and command id. Reopening a draft after navigation needs script.
