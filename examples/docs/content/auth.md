---
title: Auth & security
nav: Auth and security
description: Passwords, passkeys, sessions, API tokens and sign-in with another service, with safe defaults.
---

blood-web has the pieces of a sign-in system. You write the routes that put them together, and this page builds them in order. If a hosted login suits you better, skip to [signing in with another service](#signing-in-with-another-service).

## Set up

```blood sample=samples/auth/main.blood#main tab=main
```
```blood sample=samples/server/auth.blood#tables tab=Tables
```
```blood sample=samples/server/package.blood#auth tab=package.blood
```

`web.auth.sql.Store` keeps sessions and tokens in your database. Everything below finds it there by itself. The table of users is yours.

The three packages come on top of [the ones in the tutorial](/tutorial/#set-up). Only passwords and passkeys need `crypto`, so leave it out if people [sign in with another service](#signing-in-with-another-service).

> [!WARNING]
> `crypto.Unaudited` is Blood's own cryptography, and no outside expert has checked it. Use it while you build. On a real site, use `crypto.awslc` instead, [as the passkeys below do](#passkeys). It calls Amazon's AWS-LC library. The code that connects Blood to it is new and hasn't been audited either.

## Passwords

```blood sample=samples/server/auth.blood#sign-up tab="Add a user"
```
```blood sample=samples/server/auth.blood#helpers tab=Helpers
```

Passwords are hashed with Argon2id. Every attempt takes 19 MB of memory and a moment of work, which makes guessing expensive. A password needs at least 8 characters.

## Signing in

```blood sample=samples/server/auth.blood#sign-in tab="Sign in"
```
```blood sample=samples/server/auth.blood#check tab="Check the password"
```

The browser gets a random token in a cookie, and the database keeps only a hash of it. Someone who steals the database can't sign in with what they find.

The cookie is called `__Host-bw_session`. Browsers accept a name that starts with `__Host-` only over HTTPS and only from your exact address. Scripts can't read it, and other websites can't send it along with a form.

> [!NOTE]
> Some browsers refuse this cookie on `http://localhost`. While you develop, pass `name: "bw_session", secure: false` here and `cookie_name: "bw_session"` to `require` (after the scope, or `""` when unscoped: `require(req, "", cookie_name: "bw_session")`).

## Who is asking

Start every route that needs a person with `require`:

```blood sample=samples/server/auth.blood#guard
```

1. It finds the token. If there is an `Authorization` header, it counts and the cookie doesn't, even when the header is wrong.
2. It refuses a change that another website started with your visitor's cookie. Reads and API tokens pass, because neither can be abused that way.
3. It looks the token up, and checks that the person has the permission you named. Leave the name out to let in anyone who is signed in.

If people reach your site at several addresses, name them all in the options after the scope (pass `""` when unscoped), as in `require(req, "", csrf: .{ allowed_origin: "https://app.example, https://admin.example" })`.

You get back a `Principal`:

```blood api=pkg/web/auth/lib.blood#Principal,ActorKind
```

`actor_kind` tells you whether a person, an AI agent or another program is asking.

### More rules

These take the `Principal` and fail if the answer is no:

| Guard | Lets through |
| --- | --- |
| `require_any_scope` | Someone with one of several permissions |
| `require_role` | Someone with that role |
| `require_cookie` | A person in a browser, never an API token |

Names have to match exactly. `"notes:*"` is just a name and allows nothing else.

## Signing out

```blood sample=samples/server/auth.blood#sign-out
```

The session is gone from the database, so a copy of the cookie stops working too. `delete_user_sessions` signs someone out everywhere, and `delete_expired_sessions` clears old rows. Run it once a day.

## API tokens

Scripts and agents can't fill in a password form. Give them a token with only the permissions they need.

```blood sample=samples/server/auth.blood#token
```

They send it as `Authorization: Bearer notes_…`. The prefix makes a leaked token easy to spot, and `preview` is the part you can show in a list later. The full token can't be shown twice, because you only keep its hash.

## The routes

```blood sample=samples/server/auth.blood#routes
```

`auth_error_response` answers 401 when it doesn't know who is asking and 403 when it knows and the answer is no.

## Passkeys

With a passkey, people sign in with their face, a fingerprint or a security key. The device signs a challenge from your server, so there is no password to guess, leak or forget.

![Your server only ever sees the public key and a signature. The private key stays on the device.](diagram:passkey)

```blood sample=samples/passkey/main.blood#main tab=main
```
```blood sample=samples/passkey/package.blood#awslc tab=package.blood
```

> [!NOTE]
> Passkeys need `crypto.awslc`, even while you develop. Phones and laptops sign with P-256 or RSA, and `crypto.Unaudited` refuses both.

`web.auth.sql.PasskeyStore` keeps the passkeys in your database, in tables that `migrate` has already made. `PasskeyApi` is [`AuthApi`](#the-routes) with four more routes, and the comment above each function names its route. Signing in takes two requests, and so does adding a passkey. One asks for a challenge, and the other brings it back signed.

```blood sample=samples/server/passkey.blood#sign-in tab="Sign in"
```
```blood sample=samples/server/passkey.blood#add tab="Add a passkey"
```
```blood sample=samples/server/passkey.blood#site tab=Settings
```

`id` is your domain. A passkey works only there, so changing the domain later makes all of them useless. While you develop, use `id: "localhost"` and `origins: ["http://localhost:8080"]`. A challenge works once and runs out after five minutes.

In the browser, `c.passkey_get` opens the prompt and `sub.passkey` receives the answer:

```blood sample=samples/ui/sign_in.blood#file
```

People add a passkey once they have signed in some other way. That button is the same island with `c.passkey_create` and the other two routes.

To suggest a passkey right in the email field, give the field `autocomplete="username webauthn"`, ask for the challenge when the page opens and call `c.passkey_get(r.text(), .Conditional)`. For an account page, `web.auth.PasskeyStore` can list, rename and delete someone's passkeys.

## Signing in with another service

This is OAuth 2.0 with PKCE. The visitor leaves with a secret that only this browser holds, and comes back with a code that works only together with it.

```blood sample=samples/server/oauth.blood#config tab=Settings
```
```blood sample=samples/server/oauth.blood#start tab="Send them away"
```
```blood sample=samples/server/oauth.blood#callback tab="Welcome them back"
```

The reply holds an access token. Use it to ask the service who this is, then call `start_session` as above.

## Content security policy

A content security policy tells the browser what a page may load, so injected code has nowhere to run. [`web.http.page`](/deploy/#servers) sends one that fits the page:

| Page | May run | May connect to |
| --- | --- | --- |
| `.Static` | Nothing | Nothing |
| `.Tap` | Scripts from your site | Your site |
| `.Island` | Scripts and WebAssembly from your site | Your site |

Every tier also includes `font-src 'self'` and `manifest-src 'self'`. `web.http.csp_for` and `web.build.csp_for_tier` share one builder (`web.runtime.build_csp`), so servers and static sites send the exact same policy. To allow images or connections on another domain, or to drop `'unsafe-inline'` from `style-src` on `.Island` pages, pass `CspOptions` (`img_src`, `connect_src`, `inline_style`) instead of writing the header by hand; invalid and duplicate entries are dropped.

> [!WARNING]
> Inline scripts are blocked on every page, and `.Static` and `.Tap` block inline styles too. Put your CSS in a file.

## What you still need

- A limit on sign-in attempts. Nothing here slows down someone who tries a thousand passwords. Blood's `ratelimit` package can, but you have to call it.
- Password reset and email confirmation.
- A second step, such as a code from an authenticator app.
