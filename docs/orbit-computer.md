# Run a task on Orbit Computer

Use a dedicated, single-owner Orbit Computer VM for tasks such as “Go to Yahoo Finance and pull up a quote for Anthropic.” Orbit can find the listing, open Firefox, scroll past a banner and read the result. If a company has several share classes, check the listing before proceeding. The desktop preview also works without a VM.

## Connect from your laptop

Use a trusted single-user Mac or Linux laptop with OpenSSH, Python 3.10+ and a current Chromium browser. The [launcher](../scripts/orbit-computer/connect-orbit) accepts requests from `https://ai.brandondement.net`. The viewer and launcher listen on laptop loopback ports 6080 and 6081. Other local users and processes are part of the trust boundary. Never publish these ports or forward them to another machine.

1. Deploy the Debian 13 Orbit Computer image. Allow inbound SSH from your IP and keep all desktop ports closed at the provider. Check the SSH host fingerprint against the provider console. If you have the original image, follow the upgrade instructions below for automatic lookups and notes.
2. Close any previous local viewer tunnel. From the launcher folder run `./connect-orbit SERVER_IP -i ~/.ssh/id_ed25519`. Substitute your VM address or a trusted SSH alias. Omit `-i` if SSH already selects the correct key.
3. Open [the owner viewer](http://127.0.0.1:6080/). Close private documents and tabs. Choose **Share control** and confirm the ten-minute grant. Keep this viewer open.
4. Open [Orbit](https://ai.brandondement.net/orbit) on the same laptop. Choose **Computer → Connect** and enter the single-use terminal code in **Pairing code**. Select **Pair computer**. Allow local network access for this site if prompted. Keep the code out of chat and task descriptions.
5. Check the permissions below the task field. Enter a goal and choose **Run task**. Keep this tab visible. Turn on **Review every input** before starting if you want to approve each action.

## What runs automatically

| Capability | Default behavior |
| --- | --- |
| Observe | After you start, Orbit sends the goal, current desktop image and up to twelve recent actions, observations or replies to the selected model. A run allows up to 32 model calls or eight active minutes. Provider charges and retention may apply. The local live preview continues between tasks without sending frames to the model. |
| Scroll | Orbit scrolls and checks the result. The area directly under the pointer must match exactly. Automatic scrolling can tolerate unrelated animation elsewhere. A changed target causes a fresh observation and bounded retries. |
| Applications and notes | On an updated guest Orbit can bring forward Browser, Files or Notes and save one new plain-text note in Workspace. **Read note** shows the content at save time. Open the file on the VM for later edits. |
| Public research | Your original task and replies in **Reply & resume** can authorize a source and search terms for this task. Each term must occur in full in one of your messages. The launcher on your laptop queries Yahoo Finance for an equity symbol. It prefers a unique US listing for a company name. A network error or ambiguous match opens the lookup list. Wikipedia and web searches open in the guest browser, with DuckDuckGo used for web search. Only narrowly matched quote and article paths qualify for direct navigation. |
| Other inputs | Clicks, typing, keys and other links need **Approve & continue**. Review the exact text, address or marked target. For a task starting with a plain HTTPS link after “Visit”, “Open” or “Go to”, **Open this link & run** authorizes that first address. **Run with link review** keeps navigation subject to approval. |

The task runs in your paired tab. The hosted service receives images and task context. Your SSH key and pairing credentials stay local. The model has no shell or connection to your VM. Chat, memory and scheduled briefs stay separate. A browser visit can follow redirects and use any active browser session. Avoid sensitive work and use **Take control** for credentials. A basic connection supports screen input but lacks the separate application and research capabilities.

## Intervene or recover

- **Pause** or Escape suspends work. Switching tabs also pauses it. **Skip** declines a proposal. Type a clarification or direction and choose **Reply & resume**, or use **Resume** to recheck the desktop. Time spent paused or reviewing still counts against the viewer grant.
- **Stop** ends the task. An input already sent can finish. Orbit checks the entire frame before clicks, typing, keys and manually reviewed scrolling. A stale approval cannot authorize a new frame. If the connection breaks during an input, inspect the desktop before repeating it.
- **Take control** in the viewer revokes the guest grant. **Disconnect** in Orbit closes the client. Switching away from the Computer panel, changing model profiles, losing the heartbeat or closing the viewer ends pairing. An outstanding model call may finish and be billed. Use a fresh grant and code to reconnect.
- Stop the launcher with Ctrl+C. Ending a task or a share leaves files and applications on the VM.

## Upgrade the original Orbit Computer guest

The [guest files](../scripts/orbit-computer/guest) are for the original Orbit Debian 13 image only. A new image with these files already installed needs no upgrade. To check an existing VM, run `sudo test -S /run/orbit-bridge/tasks.sock && sudo test -S /run/orbit-seat/actions.sock` there. Both sockets must be present while the services run.

Back up your VM and save open work first. Restarting the desktop closes guest apps and revokes any active share. From the repository's `scripts/orbit-computer` folder, replace SERVER_IP and use your usual SSH identity.

```sh
COPYFILE_DISABLE=1 tar -C guest -cf - viewer.py desktop/launch desktop/actions.py desktop/shell.py |
  ssh debian@SERVER_IP 'set -e
    cd /usr/local/lib/orbit
    test -f desktop/session && test -f viewer.py || exit 1
    sudo -n tar --no-same-owner -xf -
    sudo -n chmod 755 desktop/launch
    sudo -n systemctl restart orbit-desktop.service orbit-viewer.service'
```

Use the matching launcher on your laptop. The second stream is available only while a shared desktop peer is active. Verify that the task field mentions public research. If it says **Basic connection**, check the guest services and launcher version and pair again.

## Verification

Run `python3 scripts/orbit-computer/test_link.py` and `python3 scripts/orbit-computer/tests/test_actions.py` from the repository root. The frontend tests cover autonomous and reviewed tasks, stale frames, owner interruption and uncertain writes. The integration test checks the outbound provider request and isolation from chat.

On a disposable clone, confirm the guest declines both streams before sharing. Pair, request a public quote by company name, and verify the destination, title and displayed price. Repeat with **Review every input** and decline the lookup. Revoke the grant with a review open and verify the snapshot clears and the guest receives no input.
