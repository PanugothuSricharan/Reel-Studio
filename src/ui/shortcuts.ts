// The keyboard shortcuts, grouped as CapCut groups them. Used by the help dialog and the inspector.
export const SHORTCUTS: { group: string; items: [string, string][] }[] = [
  { group: 'General', items: [
    ['Space', 'Play / pause'], ['Ctrl+Z', 'Undo'], ['Ctrl+Y', 'Redo'], ['Ctrl+S', 'Save'], ['Ctrl+O', 'Open project'],
    ['Ctrl+A', 'Select all'], ['Ctrl+C', 'Copy'], ['Ctrl+X', 'Cut'], ['Ctrl+V', 'Paste at the playhead'], ['Ctrl+D', 'Duplicate'], ['Del', 'Delete'], ['Shift+Del', 'Delete and close the gap'], ['Esc', 'Deselect'], ['?', 'This list'],
  ] },
  { group: 'Timeline', items: [
    ['Ctrl+B', 'Split'], ['Ctrl+Shift+B', 'Split all'], ['A', 'Select mode'], ['B', 'Split mode'], ['R', 'Ripple trim tool'], ['E', 'Roll tool'], ['Y', 'Slip tool'], ['U', 'Slide tool'],
    ['Q', 'Ripple trim start to playhead'], ['W', 'Ripple trim end to playhead'], ['Ctrl+L', 'Link / unlink audio and video'], ['Ctrl+M', 'Mute / unmute the selected clip\'s audio'],
    ['M', 'Add marker'], ['Shift+M', 'Next marker'], ['Ctrl+Shift+M', 'Previous marker'],
    ['J', 'Play backwards (again = faster)'], ['K', 'Stop'], ['L', 'Play forwards (again = 2x, 4x, 8x)'],
    ['Drag on empty timeline', 'Box select'], ['Alt+Drag', 'Copy a clip'], ['Esc while dragging', 'Put it back'], ['Right-click', 'Clip / track menu'],
    ['[', 'Select leftward'], [']', 'Select rightward'], ['P', 'Main track magnet'], ['N', 'Auto snapping'], ['~', 'Linkage on / off'],
    ['S', 'Preview guides'], ['Ctrl+Shift+E', 'Save frame as image'], ['Ctrl++', 'Zoom in'], ['Ctrl+−', 'Zoom out'], ['Ctrl+Scroll', 'Zoom around the mouse'], ['Scroll', 'Up / down'],
    ['Alt+Scroll / Shift+Scroll', 'Left / right'], ['Shift+Z', 'Zoom to fit timeline'],
    ['V', 'Turn clip off / on'], ['Ctrl+Shift+S', 'Extract / restore audio'],
    ['←', 'Previous frame'], ['→', 'Next frame'], ['Shift+←', 'Back 10 frames'], ['Shift+→', 'Forward 10 frames'],
    ['Home', 'First frame'], ['End', 'Last frame'], ['↑', 'Last cut point'], ['↓', 'Next cut point'],
    ['I', 'In point'], ['O', 'Out point'], ['Shift+X', 'Range from selected clips'], ['Alt+X', 'Clear range'],
    ['Ctrl+G', 'Group'], ['Ctrl+Shift+G', 'Ungroup'], ['Alt+G', 'Create compound clip'], ['Alt+Shift+G', 'Undo compound clip'],
  ] },
  { group: 'Clip', items: [
    ['Ctrl+R', 'Speed panel'], ['Shift+B', 'Curve speed'], ['Ctrl+.', 'Volume +0.1 dB'], ['Ctrl+,', 'Volume −0.1 dB'],
    ['Shift+K', 'Keyframe at playhead'], ['Alt+K', 'Show / hide keyframe panel'], ['Shift+Click', 'Add keyframe on the keyframe panel'],
  ] },
];
