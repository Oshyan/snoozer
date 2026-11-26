-- Operate only the native Open sheet belonging to this disposable browser.
on run args
  set browserPid to item 1 of args as integer
  set wantedName to item 2 of args
  tell application "System Events" to tell (first application process whose unix id is browserPid)
    if name is not "Google Chrome for Testing" then error "Expected Chrome for Testing."
    repeat 50 times
      if exists sheet 1 of front window then exit repeat
      delay 0.1
    end repeat
    if not (exists sheet 1 of front window) then error "File picker did not open."
    set pane to splitter group 1 of sheet 1 of front window
    repeat 40 times
      delay 0.1
      set fileList to outline 1 of scroll area 1 of splitter group 1 of pane
      repeat with fileRow in rows of fileList
        if value of text field 1 of UI element 1 of fileRow is wantedName then
          repeat 12 times
            select fileRow
            delay 0.15
            if enabled of button "Open" of pane then
              click button "Open" of pane
              return "opened"
            end if
          end repeat
          click button "Cancel" of pane
          return "filtered"
        end if
      end repeat
    end repeat
    error "Fixture was missing from the native file list."
  end tell
end run
