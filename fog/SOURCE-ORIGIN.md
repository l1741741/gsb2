# Source origin

The volumetric fog proofing tool in this directory was written for this GSB2
task set on 2026-12-06. It is original code in this repository: it uses only
browser-native Canvas 2D / ES Module APIs and Node's built-in test runner, with
no third-party packages, generated assets, or copied upstream code.

The physical model is the standard Beer–Lambert law
(`transmittance = exp(-optical length)`) with front-to-back alpha compositing
and density-weighted source colors; the implementation itself is hand-written
for this task. The built-in scenes are synthetic test data and do not
represent a real building, organization, or location.
