# Which exchanges open with a message? (#633, item 6a)

Start with the position on the [chosen copy](633-selected-delivery.md). A person usually wants the exchange with that position, even when a new session has taken over. An incoming message names its sender. A return names the original recipient. After checking access, look up the display name by recorded position id in the same cache for both. A retired position keeps its name. A new position with that name has a different id and a separate conversation.

Pass the recorded id to the existing [personal conversation read](633-conversation.md). A send to several recipients appears once when that position received a copy. Keep the original delivery outcomes. No generation filter applies.

**Everything with me** drops the position filter within the same recorded workspace and topology. Start there if the copy has no position. Widening starts at the latest page and keeps the chosen copy and inbox cursor. Older and Latest stay in the chosen view. Reading either view leaves other messages New.

The server derives the position from the authorised copy on each read. The browser can request the wider view but cannot supply a position id. Bind the view to the [receipt form and report](633-conversation-page.md) and preserve it on redirect. No change to storage or receipt commands.
