# Shoot a take for reconstruction

- Use one rights-cleared, continuous take. Keep the original with its audio. Leave enough time
  before and after the action to choose a trim without a cut.
- Move the camera sideways or in a shallow arc past a fixed foreground rail and a textured wall.
  The rail should shift against the wall as the camera moves. A locked camera, a pan from a fixed
  position, or a zoom alone does not supply this cue.
- Frame a moving person, the rail, the wall and readable signage. Keep the sign legible and hold
  the whole action in frame. Include a short moment when the person's hand crosses the rail in
  the image so the release test can check which surface occludes the hand.
- Lock focal length and focus. Disable digital zoom and digital stabilization. Move slowly and
  steadily. Check straight edges for wobble and add light if a faster shutter is needed to keep
  the hand, rail and signage sharp.
- Run `bun run shot run <shot-dir> assess` on the exact continuous take you plan to use. Compare the
  numbered sheet with the footage at full size. Confirm the features that shift belong to fixed
  objects at different depths. Moving people, wobble and stabilization can confuse the assessment.
- If the report finds a cut, export a continuous trim on one side and assess it as a new shot. If
  it flags weak parallax, move the camera past fixed near and far objects on the next take. If a
  finding is unknown, check its frame ranges and follow the suggested action before a solve.

The two stock takes exercise the assessment. Neither contains the signage and hand crossing
needed for the [release comparison][release].

[release]: point-cloud-prd.md#test-the-premise-before-paying-for-a-final-render
