import { useId, useState } from "react";
import { AppsIcon, AppSwitcher, CautionIcon, ExternalIcon, Menu, PersonIcon, SettingsIcon } from "barefoot-design";
import { initialsOf } from "./initials";
import { BAREFOOT_APPS } from "./siblings";

export type ProjectLink = { readonly label: string; readonly href: string };
/** What the menu says of the account, and what opens it. */
export type AccountRow = { readonly value?: string; /** What waits for the diver, added to the menu button's name with a mark on it. */ readonly attention?: string; readonly onOpen: () => void };
type MenuKind = "profile" | "apps";

function Avatar({ name }: { readonly name: string }) {
  const initials = initialsOf(name);
  return <span aria-hidden="true" className="bf-shell-avatar">{initials || <PersonIcon />}</span>;
}

function Apps() {
  return <>
    <AppSwitcher apps={BAREFOOT_APPS} />
    <p className="bf-shell-menu__note">The others open in a new tab. No record goes from one app to another.</p>
  </>;
}

/** Open state for the two menus, shared by the buttons in the top bar and in the rail. */
export function useAppMenu() {
  const [open, setOpen] = useState<MenuKind>();
  return { open, show: setOpen, close: () => setOpen(undefined) };
}
type AppMenuState = ReturnType<typeof useAppMenu>;

/** The app switcher's button, which wide screens show, and the round button with the initials. */
export function MenuButtons({ menu, name, attention }: { readonly menu: AppMenuState; readonly name: string; readonly attention?: string }) {
  const show = (kind: MenuKind) => (event: { readonly currentTarget: HTMLButtonElement }) => {
    // Safari does not focus a button that is pressed, and a dialog gives the focus back to what had it.
    event.currentTarget.focus();
    menu.show(kind);
  };
  return <div className="bf-shell-tools">
    <button aria-haspopup="dialog" aria-label={["Menu", name.trim(), attention].filter(Boolean).join(", ")} className="bf-shell-tools__button" onClick={show("profile")} type="button"><Avatar name={name} />{attention && <span aria-hidden="true" className="bf-shell-tools__mark"><CautionIcon /></span>}</button>
    <button aria-haspopup="dialog" aria-label="Barefoot apps" className="bf-shell-tools__button bf-shell-tools__apps" onClick={show("apps")} title="Barefoot apps" type="button"><AppsIcon /></button>
  </div>;
}

/** The profile menu and the app switcher. Neither makes a network request. */
export function AppMenus({ menu, name, links, accountRow, onAddName, onOpenSettings }: {
  readonly menu: AppMenuState;
  readonly name: string;
  readonly links: readonly ProjectLink[];
  /** The sign-in row. Absent while accounts are off, so there is nothing to press. */
  readonly accountRow?: AccountRow;
  readonly onAddName?: () => void;
  readonly onOpenSettings?: () => void;
}) {
  const supportId = useId();
  const appsId = useId();
  const leave = (action?: () => void) => () => {
    menu.close();
    action?.();
  };
  return <div className="bf-shell-menu">
    <Menu
      head={<div className="bf-shell-menu__who">
        <Avatar name={name} />
        {name.trim()
          ? <p className="bf-shell-menu__name">{name.trim()}</p>
          : <button className="bf-shell-menu__add" onClick={leave(onAddName)} type="button">Add your name</button>}
      </div>}
      items={[
        ...(accountRow ? [{ title: "Account", icon: <PersonIcon />, value: accountRow.value, onChoose: leave(accountRow.onOpen) }] : []),
        { title: "Settings", icon: <SettingsIcon />, onChoose: leave(onOpenSettings) },
      ]}
      label="Menu"
      onClose={menu.close}
      open={menu.open === "profile"}
      presentation="modal"
    >
      <section aria-labelledby={supportId}>
        <h2 className="bf-shell-menu__heading" id={supportId}>Support</h2>
        <ul className="bf-shell-menu__links">
          {links.map((link) => <li key={link.href}><a href={link.href} rel="noopener noreferrer" target="_blank">{link.label}<ExternalIcon /><span className="bf-sr-only"> (opens in a new tab)</span></a></li>)}
        </ul>
      </section>
      <section aria-labelledby={appsId} className="bf-shell-menu__apps">
        <h2 className="bf-shell-menu__heading" id={appsId}>Barefoot apps</h2>
        <Apps />
      </section>
    </Menu>
    <Menu
      head={<h2 className="bf-shell-menu__heading">Barefoot apps</h2>}
      items={[]}
      label="Barefoot apps"
      onClose={menu.close}
      open={menu.open === "apps"}
      presentation="modal"
    ><Apps /></Menu>
  </div>;
}
