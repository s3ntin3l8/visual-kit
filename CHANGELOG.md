# Changelog

## [0.9.0](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.8.0...visual-kit-v0.9.0) (2026-12-30)


### Features

* **check:** render the base with its own dependencies when a lockfile changes ([485ed0f](https://github.com/s3ntin3l8/visual-kit/commit/485ed0f388de7db794e0b06715b7ac25ef74c31d))


### Bug Fixes

* **capture:** keep a target's padding when the app scrolls in an inner container ([4420623](https://github.com/s3ntin3l8/visual-kit/commit/44206234e36c4ba7d65979e00c39317561b7a7ce)), refs [#56](https://github.com/s3ntin3l8/visual-kit/issues/56)
* **check:** render the working tree when the merge base does not start ([ae36b82](https://github.com/s3ntin3l8/visual-kit/commit/ae36b827bfa01f75303985926c47620e8fa7c9c5))

## [0.8.0](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.7.0...visual-kit-v0.8.0) (2026-12-13)


### Features

* reuse a cached full base render for a check narrowed by routes ([#69](https://github.com/s3ntin3l8/visual-kit/issues/69)) ([4981246](https://github.com/s3ntin3l8/visual-kit/commit/4981246a2897987684ac57791c9609fb16dafe75))

## [0.7.0](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.6.0...visual-kit-v0.7.0) (2026-12-04)


### Features

* **compare:** say what changed in a shot: a text diff and the changed element ([#64](https://github.com/s3ntin3l8/visual-kit/issues/64)) ([2d90809](https://github.com/s3ntin3l8/visual-kit/commit/2d908097464d73867aa373b2276d9e945995e106))

## [0.6.0](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.5.1...visual-kit-v0.6.0) (2026-12-04)


### Features

* **check:** CACHE_HEAD files a clean head render as the base of its own commit ([#61](https://github.com/s3ntin3l8/visual-kit/issues/61)) ([b45e353](https://github.com/s3ntin3l8/visual-kit/commit/b45e3534a2950f294fca71dc51f73572276c27a5))

## [0.5.1](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.5.0...visual-kit-v0.5.1) (2026-12-03)


### Bug Fixes

* **check:** key the cached base on the image's content, not its build id ([#59](https://github.com/s3ntin3l8/visual-kit/issues/59)) ([0a5eb46](https://github.com/s3ntin3l8/visual-kit/commit/0a5eb46174553738b98e41d773192df0efada6b0))
* **deps:** bump playwright to 1.65.2 across the pin triangle ([#55](https://github.com/s3ntin3l8/visual-kit/issues/55)) ([383e0ef](https://github.com/s3ntin3l8/visual-kit/commit/383e0ef248daa2d6228ccb7f6704875fa0f87f31))


### Performance Improvements

* **check:** render once when the working tree is the merge base ([#60](https://github.com/s3ntin3l8/visual-kit/issues/60)) ([422f048](https://github.com/s3ntin3l8/visual-kit/commit/422f048b3aa98ba1aa3921c70ab875d4d8afc84b))

## [0.5.0](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.4.1...visual-kit-v0.5.0) (2026-12-03)


### Features

* **capture:** render shots in parallel with workers, serial scenes after ([#50](https://github.com/s3ntin3l8/visual-kit/issues/50)) ([069254e](https://github.com/s3ntin3l8/visual-kit/commit/069254e4a3776e361ddcd34a538a685c52e16df4))
* **compare:** judge every shot against the merge base, check committed baselines separately, say where a shot changed ([#49](https://github.com/s3ntin3l8/visual-kit/issues/49)) ([40b64ff](https://github.com/s3ntin3l8/visual-kit/commit/40b64ff46d9fed8143a271569b6314dee9ef3bd9))

## [0.4.1](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.4.0...visual-kit-v0.4.1) (2026-11-08)


### Bug Fixes

* **capture:** a failing step names its action and selector and keeps Playwright's call log ([#42](https://github.com/s3ntin3l8/visual-kit/issues/42)) ([61c33f6](https://github.com/s3ntin3l8/visual-kit/commit/61c33f6874fa3ddbc99c609296fceacc72b225b3))

## [0.4.0](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.3.0...visual-kit-v0.4.0) (2026-11-07)


### Features

* baseHarness, render the base with the head's harness paths ([#39](https://github.com/s3ntin3l8/visual-kit/issues/39)) ([babecdc](https://github.com/s3ntin3l8/visual-kit/commit/babecdcccf56b788ac4bd5bd7bcff8dd4237f21f))
* check --repeat N, a determinism self-check ([#40](https://github.com/s3ntin3l8/visual-kit/issues/40)) ([0612913](https://github.com/s3ntin3l8/visual-kit/commit/0612913e6c5aead2fe454d475b8f7ce995c267b1))

## [0.3.0](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.2.0...visual-kit-v0.3.0) (2026-11-06)


### Features

* --fail-on-health, a verdict for new console errors and serious axe nodes ([06a3861](https://github.com/s3ntin3l8/visual-kit/commit/06a3861869bcccd7b5b0c01b9352069b9854bb13))
* configurable pixel tolerance (maxDiffPixels, threshold) in scenes.json ([240fac1](https://github.com/s3ntin3l8/visual-kit/commit/240fac14e604306a5421f42a44eda4ee83220c31))
* motion option so a scene can render with normal (not reduced) motion ([52e7aa6](https://github.com/s3ntin3l8/visual-kit/commit/52e7aa605a1fece53ea81b4a350ea69f96116268))

## [0.2.0](https://github.com/s3ntin3l8/visual-kit/compare/visual-kit-v0.1.0...visual-kit-v0.2.0) (2026-10-27)


### Features

* a host-side hook for demos that need the host ([#22](https://github.com/s3ntin3l8/visual-kit/issues/22)) ([db870bd](https://github.com/s3ntin3l8/visual-kit/commit/db870bd572317aa0e9d1f222e859f8eb1b0529eb))
* loop-only scenes as a first-class option (stills: false) ([#18](https://github.com/s3ntin3l8/visual-kit/issues/18)) ([259c9d8](https://github.com/s3ntin3l8/visual-kit/commit/259c9d824d06a8554e69cde68b7c7a562a90105b))
* optional committed baselines for a few key screens ([#24](https://github.com/s3ntin3l8/visual-kit/issues/24)) ([6a0c277](https://github.com/s3ntin3l8/visual-kit/commit/6a0c27752098440f5fff4ec2f907e4b04d98b6e3))
* record which runner rendered a committed baseline and report a stale set ([#26](https://github.com/s3ntin3l8/visual-kit/issues/26)) ([48eca65](https://github.com/s3ntin3l8/visual-kit/commit/48eca652852a2e35dbab5a45c2328870ee365879))
* run the launcher on macOS, and test its guards ([#17](https://github.com/s3ntin3l8/visual-kit/issues/17)) ([8634005](https://github.com/s3ntin3l8/visual-kit/commit/863400591db02bdc9abceb0f3476702f9a4c7f2c))


### Bug Fixes

* bound a host hook's output and stop a hook the capture gave up on ([#27](https://github.com/s3ntin3l8/visual-kit/issues/27)) ([4a3081a](https://github.com/s3ntin3l8/visual-kit/commit/4a3081ae24bfee58e068ed86d2203018688c48d6))
* let the base cache key include the files baseDeps were built from ([#21](https://github.com/s3ntin3l8/visual-kit/issues/21)) ([1308a72](https://github.com/s3ntin3l8/visual-kit/commit/1308a72d4c376244e19f9fe0de4fd8ec0f229e40))

## 0.1.0 (2026-10-26)


### Features

* find controls cut off at the viewport edge ([#15](https://github.com/s3ntin3l8/visual-kit/issues/15)) ([a62923f](https://github.com/s3ntin3l8/visual-kit/commit/a62923f9e829a3e27bf279bb7639ff01ac141fbe))
* runner, host launcher and image for reproducible screenshots and visual checks ([#2](https://github.com/s3ntin3l8/visual-kit/issues/2)) ([a759e12](https://github.com/s3ntin3l8/visual-kit/commit/a759e124b77f2df4123b32bb22468d5194c1e9b4))
