# Which notification choice wins? (#636 row 2)

Use [one core resolver](../../packages/core/src/notification-settings/notification-settings.ts) for both fields and report the scope and field behind each answer. A nearer notification choice supplies push too unless that scope or a nearer one sets push explicitly. The [lead decided on 2 Jan 2027](https://github.com/politburo/politburo/issues/636#issuecomment-8299129248) to start with [To me](../design/web-view.md#what-calls-for-attention) for both fields, refuse changes until storage arrives and leave push silent on hosts without it.
