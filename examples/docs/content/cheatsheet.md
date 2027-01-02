## Cheat sheet

Easy to get wrong:

- There are no imports. Write full names such as `web.View`, and list packages under `deps` in `package.blood`.
- `init`, `on`, `draw`, `listen` and `on_mount` can't touch the clock, the network or the disk. Ask with a command.
- `draw` runs on the server and again in the browser. Both have to give the same result.
- `return` inside an element's block leaves only that block.
- Options can't hold a string you build on the spot. `class: "row-${n}"` doesn't compile, and `v.class("row-${n}")` inside the block does.
- `v.input` keeps its text until the form is submitted. Use `v.field` when the state has to follow every keystroke.
- A command asks and a subscription receives. The same key ties them together.
- `web.Id.root()` is always the top of the island, even inside `v.scope`.
- `name: value` arguments work only for options structs. Other defaults are positional.
- `App.new` needs `State: Default`. For starting data use `App.from`, and give `Props` both `web.Wire` and `Default`. The page mounts `app().with(props)`, and `bw_call` passes plain `app()`.
- `[a, b]` is a fixed-size array. For a `Vec` in a generic call such as `reply_json`, write `let rows: Vec<Note> = [a, b]` first.
- For an attribute that `v.field` has no option for, pass `attrs: [("maxlength", "200")]`.
- `dispatch_bare` ignores requests, timers and shortcuts without an error. `dispatch_prod` handles them. `dispatch` adds animation and hot reload.
- `refresh` drops a request that's still on its way. You don't call `cancel` first.
- `Mutation.receive` returns `true` only when the server saved it. An error of yours is in `error()`.
- `serve` and `check_csrf` refuse a save without an `Origin` header, and so does `require` when it finds a cookie. Browsers send the header. `curl` and tests have to add it.
- Passkeys need `crypto.awslc`. `crypto.Unaudited` refuses the signatures that phones and laptops make.
- Validate before you write in `apply_push`. `.Refuse` doesn't undo what your function already saved.
- Islands hydrate. They don't resume.

### A component and its test

```blood sample=samples/ui/state.blood#timer
```
```blood sample=samples/ui/state.blood#listen
```
```blood sample=samples/ui/state.blood#test
```
```blood api=pkg/web/test_app.blood#TestApp.new,TestApp.state,TestApp.send,TestApp.click,TestApp.double_click,TestApp.input,TestApp.change,TestApp.toggle,TestApp.key_down,TestApp.key_up,KeyOptions,TestApp.focus,TestApp.blur,TestApp.hover,TestApp.unhover,TestApp.submit,TestApp.tick,TestApp.pending_fetches,TestApp.reply_json,TestApp.render_html
```

### A component inside another

```blood sample=samples/ui/parts.blood#child
```
```blood sample=samples/ui/parts.blood#parent
```

### A form

```blood sample=samples/ui/views.blood#form
```

### Compile it for the browser

```blood sample=demos/app/app.blood#export
```
```blood sample=demos/app/package.blood
```
```sh
blood build counter.bw_call -o target/counter.wasm --emit cdylib \
  --target wasm32-unknown-unknown --opt z --lto full
```

### View

```blood api=pkg/web/view.blood#View.text,View.el,View.class,View.attr,View.link,View.button,View.field,View.checkbox,View.form,View.submit,View.each,View.scope,View.child_id,View.on,View.on_click
```
```blood api=pkg/web/form.blood#View.typed_form,View.input,InputOptions
```
```blood api=pkg/web/types.blood#Attrs,ButtonOptions,FieldOptions,FieldKind
```
```blood api=pkg/web/elements.blood#View.tag,View.cls,View.cls_text,View.void_tag,View.button_with,View.option,View.on_change,View.tap_button
```
```blood api=pkg/web/app.blood#View.mount,App.new,App.from,App.with,App.listen,App.on_mount
```
```blood api=pkg/web/types.blood#MountOptions,Boot
```

### Ready-made components (`web.ui`)

Keep the value in `State`, call `step` in `on` and `draw` in `draw`, with the same options in both.

```blood api=pkg/web/ui/combobox.blood#Combobox.Item,Combobox.step,Combobox.draw
```
```blood api=pkg/web/ui/dialog.blood#Dialog.show_modal,Dialog.close,Dialog.step,Dialog.draw
```
```blood api=pkg/web/ui/popover.blood#Popover.hide,Popover.step,Popover.draw
```
```blood api=pkg/web/ui/sortable.blood#Sortable.step,Sortable.row_attrs,Sortable.draw_handle,Sortable.draw_live,reorder
```
```blood api=pkg/web/ui/inline_edit.blood#InlineEdit.step,InlineEdit.accept,InlineEdit.reject,InlineEdit.draw
```
```blood api=pkg/web/ui/segmented.blood#segmented_step,segmented
```
```blood api=pkg/web/ui/toast.blood#ToastQueue.push,ToastQueue.dismiss,ToastQueue.draw
```

### Commands

```blood api=pkg/web/cmd.blood#Cmds.send,Cmds.focus,Cmds.fetch,Cmds.abort,Cmds.navigate,Cmds.load,Cmds.scope
```
```blood api=pkg/web/browser.blood#Cmds.show_modal,Cmds.close_dialog,Cmds.scroll_into_view,Cmds.storage_get,Cmds.storage_set,Cmds.clipboard_write,Cmds.broadcast
```

### Subscriptions

```blood api=pkg/web/subs.blood#Subs.response,Subs.events,Subs.after,Subs.every,Subs.shortcut,Subs.online,Subs.visible,Subs.scope
```
```blood api=pkg/web/events.blood#ShortcutOptions
```
```blood api=pkg/web/browser_subs.blood#Subs.storage,Subs.clipboard,Subs.media,Subs.intersect,Subs.broadcast
```

### Endpoints, queries and mutations

```blood sample=samples/ui/notes.blood#contract
```
```blood sample=samples/ui/notes.blood#save
```
```blood sample=samples/ui/notes.blood#saved
```
```blood api=pkg/web/query.blood#Query.idle,Query.seeded,Query.load,Query.refresh,Query.cancel,Query.receive
```
```blood api=pkg/web/rpc.blood#Mutation.idle,Mutation.run,Mutation.receive
```

### A server

```blood sample=tutorial/step1/server.blood#file
```
```blood sample=samples/server/notes.blood#create
```
```blood sample=samples/server/notes.blood#test
```
```blood sample=samples/server/notes.blood#post
```
```blood api=pkg/web/http/lib.blood#page,see_other,check_csrf
```
```blood api=pkg/web/http/runtime.blood#RuntimeCache.new,RuntimeCache.serve,RuntimeCache.serve_prefix
```
```blood api=pkg/web/http/page_assets.blood#serve_assets,serve_assets_cached
```
```blood api=pkg/web/http/rpc.blood#serve,serve_empty,RpcOptions
```
```blood api=pkg/web/http/auth.blood#require,RequireOptions,session_cookie_header
```

### Passkeys

Both `begin_` functions return options and a challenge. Store the challenge, send the options, and pass the browser's answer to `finish_`.

```blood sample=samples/server/passkey.blood#sign-in
```
```blood api=pkg/web/auth/webauthn.blood#begin_registration,finish_registration,begin_authentication,finish_authentication
```
```blood api=pkg/web/browser_passkey.blood#Cmds.passkey_create,Cmds.passkey_get,Cmds.passkey_abort,Cmds.passkey_available,Subs.passkey,PasskeyOutcome,PasskeyError
```

### A synced room

```blood sample=tutorial/step6/store.blood#push
```
```blood sample=tutorial/step6/server.blood#handlers
```
```blood api=pkg/sync/sql/push.blood#Verdict,apply_push,apply_push_events
```
```blood api=pkg/web/http/sync.blood#room_push,room_pull,sync_batch_too_large_response
```

### A static site

```blood sample=samples/site/build.blood#build
```
```blood sample=samples/site/package.blood
```
