# Changelog

## [1.3.0](https://github.com/pugliatechs/polpo/compare/v1.2.5...v1.3.0) (2026-12-12)


### Features

* **campaigns:** keep the agent working between decisions, with verdicts and budgets ([385acaa](https://github.com/pugliatechs/polpo/commit/385acaaa30f0136da22a53abc5e99822e6aaf0e0))
* **gateway:** deliver messages to desk sessions through a Stop hook ([303ae55](https://github.com/pugliatechs/polpo/commit/303ae5508df86e3d7d2eb4293c8500b2cf808721))
* **gateway:** messages from other agents into live sessions ([8ee7f5f](https://github.com/pugliatechs/polpo/commit/8ee7f5ff2d69416e549809f008e853325a2d9581))
* **gateway:** start sessions from the gateway, and let them work in the operator's Chrome under polpo's guard ([dfc8c58](https://github.com/pugliatechs/polpo/commit/dfc8c58f82ecb9e14dc2bca4df5b46b37e9dd5e9))
* **gateway:** the reply to a message, in its status and as a stream ([e5dd9a7](https://github.com/pugliatechs/polpo/commit/e5dd9a756c17905ec5aee35c26ff2239fcf76524))


### Bug Fixes

* **agents:** agents and gates no longer inherit the session that started polpo ([968a09f](https://github.com/pugliatechs/polpo/commit/968a09ff3bf64bb8c6fe437d86179fc9a5313a3b))
* **campaigns:** isolated sessions refuse messages from other sessions ([30be7a6](https://github.com/pugliatechs/polpo/commit/30be7a65ee2a35dbd554c0aa56f072dc38826bc9))
* **campaigns:** run without the desk's settings or auto mode, and gate the write-back ([343c469](https://github.com/pugliatechs/polpo/commit/343c4695fddd489311e18d6761422cabe31d2025))
* **gateway:** desk delivery fails closed on an unknown mode, and the hook checks polpo is alive ([add68ce](https://github.com/pugliatechs/polpo/commit/add68ce17de1eb316c5342a5495962e421106651))
* **gateway:** desk sessions take messages on open or resume and stay listed while a hook waits ([f4fd5ed](https://github.com/pugliatechs/polpo/commit/f4fd5ed3f6479d51de630cb755947129e7216032))
* **hooks:** keep the hook bridge's socket, state and log in a private directory ([6df52c1](https://github.com/pugliatechs/polpo/commit/6df52c13690b5a7d1af861b6f8509e88a4a5ef8b))
* **hooks:** polpo hooks prints settings Claude Code reads, and the hooks follow its current input and output ([25e3d03](https://github.com/pugliatechs/polpo/commit/25e3d03f74beef7a4bc7dac386682f60dadc44c2))
* **sessions:** a session polpo starts takes its first prompt as firstPrompt ([02410de](https://github.com/pugliatechs/polpo/commit/02410dec73ab9047e14cf37ee72bd764a3eb5d61))

## [1.2.5](https://github.com/pugliatechs/polpo/compare/v1.2.4...v1.2.5) (2026-11-17)


### Bug Fixes

* **auth:** keep the agent token out of links, and refuse it in a URL ([10c27ba](https://github.com/pugliatechs/polpo/commit/10c27ba17a45d02d0a3ada60926b0c02660ea78a))
* **deps:** update ws, body-parser, proxy-addr, qs and follow-redirects within their ranges ([229f673](https://github.com/pugliatechs/polpo/commit/229f673a54cb577ee0f4f902567c2fa082595d5f))
* **gateway:** run gateway tasks in auto mode instead of with no permission checks ([70343de](https://github.com/pugliatechs/polpo/commit/70343de180734f41060e1904d20802199e97e88c))
* **server:** give tunnels a listener of their own, and stop trusting the machine name ([c6f6f4c](https://github.com/pugliatechs/polpo/commit/c6f6f4cdc1f1def721cb8a7153d6162dfa2489c6))
* **server:** keep the version and session count off the public health check ([ec0a11e](https://github.com/pugliatechs/polpo/commit/ec0a11e2018b1b25aa3a41b723e909db831817f1))
* **server:** listen on loopback by default and refuse DNS rebinding ([eb19b12](https://github.com/pugliatechs/polpo/commit/eb19b12092a93a0263db033bfb324f317d422b08))
* **sessions:** keep a session's permission mode, and filter secrets from the gateway ([f60f97d](https://github.com/pugliatechs/polpo/commit/f60f97d5b519acc59d90f125501b7a82902dd842))
* **tunnel:** make --tunnel ssh start at all ([c026741](https://github.com/pugliatechs/polpo/commit/c026741002f0128b6abec56790d816e381bb9a82))

## [1.2.4](https://github.com/pugliatechs/polpo/compare/v1.2.3...v1.2.4) (2026-10-10)


### Features

* **gateway,mind:** longer, configurable task timeouts ([25b2b47](https://github.com/pugliatechs/polpo/commit/25b2b477f9decb55080469ed1a0e44e3f48624f1))
* **gateway:** let external agents see live coding sessions and follow them ([3546764](https://github.com/pugliatechs/polpo/commit/3546764e805870d39f2b17b562abc1b1f899fe69))
* **sessions:** one writer at a time, and let the gateway continue a session ([34a0261](https://github.com/pugliatechs/polpo/commit/34a02612178887950f5bc32afc2f3162d05b5e76))


### Bug Fixes

* **tunnel:** restart a tunnel that is running but no longer connected ([59cd0d8](https://github.com/pugliatechs/polpo/commit/59cd0d8b92b774502c1b2a2f703d807efcb6dc8f))
* **web:** re-sync the tunnel QR after the dashboard reconnects ([fed8d3f](https://github.com/pugliatechs/polpo/commit/fed8d3fd4229bf27ae1fbffa0926832793c1d90e))


### Miscellaneous Chores

* release 1.2.4 ([a165126](https://github.com/pugliatechs/polpo/commit/a1651269d7e25a3ad9322089c92446ed894a9af1))

## [1.2.3](https://github.com/pugliatechs/polpo/compare/v1.2.2...v1.2.3) (2026-09-24)


### Features

* **gateway:** let external agents follow up on a goal or ask about its result ([42c7696](https://github.com/pugliatechs/polpo/commit/42c7696a0c75053773f30fe536ae2ee0afa36905))
* **mind:** answer a blocked arm instead of killing and replacing it ([58d70ad](https://github.com/pugliatechs/polpo/commit/58d70ad194e5f6ac797db7f2312ca2ace8b55750))
* **mind:** make guardrail refusals visible instead of silent ([31e292d](https://github.com/pugliatechs/polpo/commit/31e292d81302be35fb3719e2081e2339cc3c6a0e))
* **mind:** show a goal's result, and let the user follow up on it or ask about it ([da7b8d1](https://github.com/pugliatechs/polpo/commit/da7b8d1ba6dc324fc82befb83495da5694910168))
* **tunnel:** supervise the tunnel and announce rotated URLs ([870ddb5](https://github.com/pugliatechs/polpo/commit/870ddb5d6c4fd5eb47d95b3cce711cb7c9eae232))
* **web:** group gateway tasks in their own sidebar section ([d2ded19](https://github.com/pugliatechs/polpo/commit/d2ded198fc1ee02c88391ca1012ca3a91b89885e))


### Bug Fixes

* **agent:** send the origin tag at registration, and label the live sessions ([563b2dc](https://github.com/pugliatechs/polpo/commit/563b2dc55402a37da6c781c313182c50680c99b4))
* **codex:** stop passing flags that codex exec no longer accepts ([58695b9](https://github.com/pugliatechs/polpo/commit/58695b946a2611398c33d2642928381247846c1b))
* **gateway:** give external callers the result of a goal ([1aab995](https://github.com/pugliatechs/polpo/commit/1aab99597e8f61fe53dae2ade5c22d10a620db8b))
* **mind:** give the mind back the output of its own arms ([302688c](https://github.com/pugliatechs/polpo/commit/302688cfe8b1759459a84d6fcec551d83ef578c6))
* **mind:** stop writing prompt text into the verbose agent log ([848bb93](https://github.com/pugliatechs/polpo/commit/848bb939cb89745f99d82d0f45051c21a370c074))
* **mind:** the dispatch line printed the task description twice ([7b4dd90](https://github.com/pugliatechs/polpo/commit/7b4dd90f0ac96d4f36f7f9268a1e6a1d31030ca0))
* **sessions:** resume a session from the directory it was created in ([63980e3](https://github.com/pugliatechs/polpo/commit/63980e3743998afcba30ca8a735ea1b09890dea2))
* **tunnel:** say why a tunnel failed, and keep retrying one that fails at startup ([a5cce6c](https://github.com/pugliatechs/polpo/commit/a5cce6c9dc63b5a0a3540c5ec9bb06e0a08157e2))
* **web:** inline action buttons did nothing, and attribute escaping was unsafe ([f273e8f](https://github.com/pugliatechs/polpo/commit/f273e8ffb480f16255279090b5c57c50d8e11c34))
* **web:** show the Builder Profile from page load instead of tens of seconds later ([225ce7a](https://github.com/pugliatechs/polpo/commit/225ce7a2f3fd49f3c99c9455114f505c08337236))
* **web:** the Builder Profile explainer opened off-screen and could not be closed ([cec80dd](https://github.com/pugliatechs/polpo/commit/cec80ddf35cc368fa61de4999ccb7b93651f3e52))
* **web:** version display goes empty / stale after polpo release ([72c9805](https://github.com/pugliatechs/polpo/commit/72c9805b609494e54988a023e48967a09e9df74c))


### Miscellaneous Chores

* release 1.2.3 ([736a6d7](https://github.com/pugliatechs/polpo/commit/736a6d7f3e2472fd4e045b7b5fe59e9e3db436bb))

## [1.2.2](https://github.com/pugliatechs/polpo/compare/v1.2.1...v1.2.2) (2026-06-30)


### Features

* **gateway:** optional model override on POST /v1/tasks ([f424c34](https://github.com/pugliatechs/polpo/commit/f424c34aeb3c2ce78889d65e932a3e15debd9fd8))
* **mind,web:** inline action buttons for plan approval + arm escalation ([a085792](https://github.com/pugliatechs/polpo/commit/a0857920f8fd7e2cc7d5ee4fa35de47243832c08))
* **mind:** interactive plan approval + escalation on blocker ([ea4de1e](https://github.com/pugliatechs/polpo/commit/ea4de1ebf4de7919e9caffa0a7a8b5446d53b24c))
* **server,web:** mobile setup QR codes for trust-localhost dashboards ([b367fa9](https://github.com/pugliatechs/polpo/commit/b367fa929d8d61c34f8164e7ca0289039acb54a0))
* **server,web:** paginate + cache /api/sessions; "View all" modal replaces infinite scroll ([12d2e1d](https://github.com/pugliatechs/polpo/commit/12d2e1d973a9d2fa9ed46233e9852c01846f59e0))


### Bug Fixes

* **mind:** watcher only alerts on mind-owned arms, not user sessions ([bc5b9e3](https://github.com/pugliatechs/polpo/commit/bc5b9e34975873879227802f3e0c135a21b174aa))


### Miscellaneous Chores

* drop hand-written release notes file; CI generates them ([fa103b2](https://github.com/pugliatechs/polpo/commit/fa103b2855f0e23310b15574cdfd8fa16fcada6f))

## [1.2.1](https://github.com/pugliatechs/polpo/compare/v1.2.0...v1.2.1) (2026-06-20)


### Features

* **gateway:** session discovery + Builder Profile + goals SSE + client-label fallback ([ef90420](https://github.com/pugliatechs/polpo/commit/ef904204973e5af7f3998b079aa459a3a284bffb))
* **profile:** Builder Profile — local activity analyzer + CLI ([d39d9ca](https://github.com/pugliatechs/polpo/commit/d39d9ca8c9426a904cb3e7d8bd792a01a0a98fab))
* **server:** per-instance message seq + clientMsgId pass-through ([309be25](https://github.com/pugliatechs/polpo/commit/309be25616fa1837b997d8c6fad0d8da25320eff))
* **server:** session outbox — agent → phone file transfer for dashboard sessions ([bdbb5f3](https://github.com/pugliatechs/polpo/commit/bdbb5f3e213137f91a4f145cc6ac902f5bd63649))
* **util:** shared timestamped logger + microsecond-precision log prefix ([02b9d73](https://github.com/pugliatechs/polpo/commit/02b9d732c1afa5cdf9eb8cf25a4ee540fd85db4f))
* **web:** v1.2.1 frontend bundle — outbox UI, optimistic prompts, model picker, Builder Profile card, mind arm grouping ([5c92ed4](https://github.com/pugliatechs/polpo/commit/5c92ed48b607e70cea5d340cca853481fa2d9d90))


### Bug Fixes

* **sessions:** preserve plain-string user prompts in history loader ([979cffc](https://github.com/pugliatechs/polpo/commit/979cffcfde24e4f2d34da14c99fa5e72d5f2af4b))
* **tunnel:** require multi-segment subdomain for Cloudflare Quick Tunnel URL ([cac0dcb](https://github.com/pugliatechs/polpo/commit/cac0dcb419d30fc4f49ebd60b6b7277de94727e0))

### Refactoring

* **agent,mind:** extract OneShotAgentRunner; unify gateway + mind spawn lifecycle ([d75b49c](https://github.com/pugliatechs/polpo/commit/d75b49c))
* **util:** route all server/mind/agent/hooks/tunnel logs through makeLogger ([0000b91](https://github.com/pugliatechs/polpo/commit/0000b91))

### Documentation

* v1.2.1 documentation pass — one-shot architecture, outbox, gateway, agent-facing guide ([fc48644](https://github.com/pugliatechs/polpo/commit/fc48644))

### Miscellaneous Chores

* pin release to 1.2.1 ([173b58e](https://github.com/pugliatechs/polpo/commit/173b58e122255f6244f83ceb5364924251ce1aa6))

## [1.2.0](https://github.com/pugliatechs/polpo/compare/v1.1.9...v1.2.0) (2026-05-14)


### Features

* Bidirectional file transfer for the /v1 gateway ([137c54a](https://github.com/pugliatechs/polpo/commit/137c54ad4b04632e14173ab21743f58296135c3b))
* Programmatic /v1 gateway for remote agent execution ([8ac2898](https://github.com/pugliatechs/polpo/commit/8ac2898c3239635f1448a76060c04fe56d9248d7))


### Bug Fixes

* Skip dashboard static-auth for /v1 gateway paths ([c108f0a](https://github.com/pugliatechs/polpo/commit/c108f0a9378b37d1855e49787fbe69f9f7312da0))
