# Run a task on Orbit Computer

Orbit can work on a Linux desktop of your own, for tasks such as “Go to Yahoo Finance and pull up a quote for Anthropic.” It finds the listing, opens Firefox, scrolls past a banner and reads the result. If a company has several share classes, check the listing before proceeding. Use a dedicated VM with a single owner. The desktop preview also works without one.

The VM connects to Orbit by itself, over an outbound connection it keeps open. There is nothing to run on your own computer, no port to open on the VM, and Orbit holds no login to it.

## Pair a VM, once

1. Deploy the Orbit Debian 13 image. If the VM predates the Orbit link, [upgrade it](#upgrade-a-vm-in-place) first.
2. Open **Orbit → Computer → Connect** and choose **Pair a computer**. Orbit shows a command with a single-use address, valid for one hour.
3. Run the command on the VM as an administrator. For a new VM you can put it in the cloud-init user data instead:

   ```yaml
   runcmd:
     - [orbit-pair, 'ADDRESS']
   ```

The panel connects as soon as the VM does. From then on the VM reconnects after a reboot, a network change or a deploy. One VM is paired at a time: pairing another replaces it, and **Unpair** forgets it. Anyone who redeems the address first becomes your computer, so keep it private.

The VM needs outbound HTTPS to your Workshop. A deployment behind Cloudflare Access needs a bypass policy for `/api/orbit-computer/*`, which checks the VM's own key.

On Vultr, cloud-init also needs the lines below, or the VM has no usable login. Vultr's own configuration otherwise replaces the image's `debian` user.

```yaml
#cloud-config
vendor_data:
  enabled: false
users:
  - default
ssh_authorized_keys:
  - ssh-ed25519 REPLACE_WITH_THE_PUBLIC_KEY_BLOB
```

## What runs automatically

| Capability | Default behavior |
| --- | --- |
| Observe | After you start, Orbit sends the goal, current desktop image and up to twelve recent actions, observations or replies to the selected model. A run allows up to 32 model calls or eight active minutes. Provider charges and retention may apply. The live preview continues between tasks without sending frames to the model. |
| Scroll | Orbit scrolls and checks the result. The area directly under the pointer must match exactly. Automatic scrolling can tolerate unrelated animation elsewhere. A changed target causes a fresh observation and bounded retries. |
| Applications and notes | Orbit can bring forward Browser, Files or Notes and save one new plain-text note in Workspace. **Read note** shows the content at save time. Open the file on the VM for later edits. |
| Public research | Your original task and replies in **Reply & resume** can authorize a source and search terms for this task. Each term must occur in full in one of your messages. The VM queries Yahoo Finance for an equity symbol. It prefers a unique US listing for a company name. A network error or ambiguous match opens the lookup list. Wikipedia and web searches open in the guest browser, with DuckDuckGo used for web search. Only narrowly matched quote and article paths qualify for direct navigation. |
| Other inputs | Clicks, typing, keys and other links need **Approve & continue**. Review the exact text, address or marked target. For a task starting with a plain HTTPS link after “Visit”, “Open” or “Go to”, **Open this link & run** authorizes that first address. **Run with link review** keeps navigation subject to approval. |

The task runs in your Orbit tab, which must stay open and visible. Turn on **Review every input** before starting to approve each action. Chat, memory and scheduled briefs stay separate.

## What the connection allows

- Only the owner of the Orbit workspace can pair, open or unpair its computer. Someone signed in as you could therefore use that desktop and any site signed in on it. Avoid sensitive accounts there.
- A session can see the screen, send pointer and keyboard input, open the three applications, open a page and create a note. It has no shell and no administrator access. The VM checks each input Orbit proposes against the screen it was proposed for, and refuses it if the screen has changed. Your own input while you have control is not checked, and can use any key the desktop accepts.
- Screens and inputs pass through the Workshop and are not stored. The Workshop keeps only hashes of the pairing secret and the VM's key.
- A page can try to mislead the model. Clicks, typing and most links wait for you for that reason.

## Intervene or recover

- **Pause** or Escape suspends work. Switching tabs also pauses it. **Skip** declines a proposal. Type a clarification or direction and choose **Reply & resume**, or use **Resume** to recheck the desktop.
- **Stop** ends the task. An input already sent can finish. If the connection breaks during an input, inspect the desktop before repeating it.
- **Disconnect** ends the session and leaves applications running. Leaving the Computer panel, closing the tab or losing the connection does the same. The VM ends a session it has not heard from for 90 seconds.
- **Take control** pauses the task and gives you the desktop, for example to sign in to a site. See [below](#use-the-desktop-yourself).
- If the VM shows as offline, check it with `systemctl status orbit-link` and `journalctl -u orbit-link`.

## Use the desktop yourself

Choose **Take control** in the Computer panel. The desktop fills the window, and your mouse and keyboard work on it until you choose **Hand back control**. Orbit does nothing and sees nothing meanwhile. A paused task continues when you then choose **Resume**, from the screen as you left it.

- On a Mac, Command works as Ctrl. The browser keeps a few shortcuts for itself, such as the ones that open or close a tab.
- Pasting types the text you last copied on your device, up to 10,000 characters. After Ctrl+C or Ctrl+X on the desktop, it pastes what you copied there until you click elsewhere. Text copied on the desktop does not reach your device.
- **Shift+Esc** takes the keyboard off the desktop. Every other key goes to it.
- Typing needs a hardware keyboard. On a phone or tablet you can only tap and drag.

If the button is missing, [upgrade the VM](#upgrade-a-vm-in-place).

## Owner viewer

The viewer is reached over SSH and does not need Orbit. **Take control** there ends an Orbit session at once. Allow inbound SSH from your IP only, run the command below with your VM's address, and open <http://127.0.0.1:6080/>.

```sh
ssh -N -L 127.0.0.1:6080:127.0.0.1:6080 debian@SERVER_IP
```

## Upgrade a VM in place

The [guest files](../scripts/orbit-computer/guest) are for the Orbit Debian 13 image only. Save open work first: restarting the desktop closes its applications. From the repository's `scripts/orbit-computer` folder, replace SERVER_IP and use your usual SSH identity.

```sh
COPYFILE_DISABLE=1 tar -C guest -cf - . |
  ssh debian@SERVER_IP 'set -e
    cd /usr/local/lib/orbit
    test -f desktop/session && test -f viewer.py || exit 1
    sudo -n tar --no-same-owner --no-overwrite-dir -xf -
    sudo -n chmod -R u=rwX,go=rX .
    sudo -n chmod 755 desktop/launch install-link
    sudo -n ./install-link
    sudo -n systemctl restart orbit-desktop.service orbit-viewer.service
    sudo -n systemctl try-restart orbit-link.service'
```

## Verification

Run `test_link.py`, `tests/test_actions.py` and `tests/test_viewer.py` in `scripts/orbit-computer` with `python3`. The frontend tests cover pairing, autonomous and reviewed tasks, stale frames, owner interruption, taking control and uncertain writes. The backend and integration tests cover the pairing secrets, the relay and the model request.

On a disposable VM, pair it and request a public quote by company name. Verify the destination, title and displayed price. Repeat with **Review every input** and decline the lookup. Choose **Take control** in the panel with a review open, type in Notes, hand back control and verify that the proposal is gone. Choose **Take control** in the viewer with a review open and verify the session ends and the guest receives no input. Reboot the VM and check that it comes back by itself.
