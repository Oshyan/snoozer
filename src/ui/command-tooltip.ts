export function commandTooltip(
  label: string,
  commands: chrome.commands.Command[],
  name?: string,
): string {
  const shortcut = name && commands.find((command) => command.name === name)?.shortcut;
  return shortcut ? `${label} (${shortcut})` : label;
}

export function updateToolbarTooltip(commands: chrome.commands.Command[]): Promise<void> {
  return chrome.action.setTitle({ title: commandTooltip('Snoozer', commands, '_execute_action') });
}
