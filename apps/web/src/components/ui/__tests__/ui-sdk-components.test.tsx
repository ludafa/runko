import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ThemeToggle } from '@/components/theme-toggle';
import { Badge } from '@/components/ui/badge';
import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import {
  ButtonGroup,
  ButtonGroupSeparator,
  ButtonGroupText,
} from '@/components/ui/button-group';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSeparator,
  FieldSet,
} from '@/components/ui/field';
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from '@/components/ui/hover-card';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
} from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { OverflowMenu, OverflowMenuItem } from '@/components/ui/overflow-menu';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { ConversationDetailsDialog } from '@/features/chat/components/conversation-details-dialog';
import type { Conversation } from '@/features/chat/schema';

describe('ui-sdk migrated UI components', () => {
  it('Button fires onClick, omits aria-disabled when enabled, and blocks clicks when disabled', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const onBlocked = vi.fn();

    render(
      <>
        <Button type="button" onClick={onSave}>
          Save changes
        </Button>
        <Button type="button" disabled onClick={onBlocked}>
          Disabled save
        </Button>
      </>,
    );

    const saveBtn = screen.getByRole('button', { name: 'Save changes' });
    const disabledBtn = screen.getByRole('button', { name: 'Disabled save' });

    expect(saveBtn).not.toHaveAttribute('aria-disabled');
    expect(disabledBtn).toBeDisabled();

    await user.click(saveBtn);
    await user.click(disabledBtn);

    expect(onSave).toHaveBeenCalledOnce();
    expect(onBlocked).not.toHaveBeenCalled();
  });

  it('ThemeToggle switches root dark class and updates aria-label', async () => {
    const user = userEvent.setup();
    document.documentElement.classList.remove('dark');

    render(<ThemeToggle />);

    const toDark = screen.getByRole('button', {
      name: 'Switch to dark theme',
    });
    await user.click(toDark);
    expect(document.documentElement).toHaveClass('dark');

    const toLight = screen.getByRole('button', {
      name: 'Switch to light theme',
    });
    await user.click(toLight);
    expect(document.documentElement).not.toHaveClass('dark');
  });

  it('renderElement wrappers merge props for Badge, Breadcrumb, and ButtonGroup', () => {
    render(
      <>
        <Badge render={<a href="/changelog" />} variant="outline">
          v2.0
        </Badge>
        <Breadcrumb>
          <BreadcrumbList>
            <BreadcrumbItem>
              <BreadcrumbLink render={<a href="/home" />}>Home</BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbEllipsis />
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>Current</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
        <ButtonGroup>
          <ButtonGroupText render={<span data-testid="prefix" />}>
            https://
          </ButtonGroupText>
          <ButtonGroupSeparator />
          <Button type="button">Go</Button>
        </ButtonGroup>
      </>,
    );

    const badgeLink = screen.getByRole('link', { name: 'v2.0' });
    expect(badgeLink).toHaveAttribute('data-slot', 'badge');
    expect(badgeLink).toHaveAttribute('href', '/changelog');

    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute(
      'data-slot',
      'breadcrumb-link',
    );
    expect(screen.getByTestId('prefix')).toHaveAttribute(
      'data-slot',
      'button-group-text',
    );
  });

  it('Field associates labels, descriptions, and deduplicated errors with Input', async () => {
    const user = userEvent.setup();
    render(
      <FieldSet>
        <FieldLegend>Workspace</FieldLegend>
        <FieldGroup>
          <Field data-invalid="">
            <FieldLabel>Project name</FieldLabel>
            <Input aria-invalid="true" placeholder="Enter name" />
            <FieldDescription>Visible in the header.</FieldDescription>
            <FieldError
              errors={[
                { message: 'Name is required' },
                { message: 'Name is required' },
              ]}
            />
          </Field>
          <FieldSeparator>or</FieldSeparator>
        </FieldGroup>
      </FieldSet>,
    );

    const input = screen.getByRole('textbox', { name: 'Project name' });
    await user.type(input, 'Runko');

    expect(input).toHaveValue('Runko');
    expect(screen.getByText('Visible in the header.')).toBeInTheDocument();
    expect(screen.getAllByText('Name is required')).toHaveLength(1);
  });

  it('InputGroup, Textarea, and InputGroupAddon handle input and focus', async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();

    render(
      <>
        <InputGroup>
          <InputGroupAddon>
            <InputGroupText>@</InputGroupText>
          </InputGroupAddon>
          <InputGroupInput aria-label="Handle" />
          <InputGroupAddon align="inline-end">
            <InputGroupButton onClick={onClear}>Clear</InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
        <InputGroup>
          <InputGroupTextarea aria-label="Notes" />
        </InputGroup>
        <Textarea aria-label="Standalone notes" />
      </>,
    );

    const handle = screen.getByRole('textbox', { name: 'Handle' });
    expect(handle).toHaveAttribute('data-input-group-control');
    await user.click(screen.getByText('@'));
    expect(handle).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onClear).toHaveBeenCalledOnce();

    const notes = screen.getByRole('textbox', { name: 'Notes' });
    expect(notes).toHaveAttribute('data-input-group-control');
    await user.type(notes, 'hello');
    expect(notes).toHaveValue('hello');
  });

  it('Checkbox toggles with click and keyboard Space, paired with Label', async () => {
    const user = userEvent.setup();
    const onCheckedChange = vi.fn();

    render(
      <div className="flex items-center gap-2">
        <Checkbox id="terms" onCheckedChange={onCheckedChange} />
        <Label htmlFor="terms">Accept terms</Label>
      </div>,
    );

    const checkbox = screen.getByRole('checkbox', { name: 'Accept terms' });
    expect(checkbox).toHaveAttribute('aria-checked', 'false');

    await user.click(screen.getByText('Accept terms'));
    expect(checkbox).toHaveAttribute('aria-checked', 'true');
    expect(checkbox).toHaveAttribute('data-checked', '');

    checkbox.focus();
    await user.keyboard(' ');
    expect(checkbox).toHaveAttribute('aria-checked', 'false');
    expect(onCheckedChange).toHaveBeenCalledTimes(2);
  });

  it('Separator sets orientation attributes', () => {
    render(
      <>
        <Separator data-testid="sep-h" />
        <Separator data-testid="sep-v" orientation="vertical" />
      </>,
    );

    expect(screen.getByTestId('sep-h')).toHaveAttribute(
      'data-orientation',
      'horizontal',
    );
    expect(screen.getByTestId('sep-v')).toHaveAttribute(
      'data-orientation',
      'vertical',
    );
  });

  it('Collapsible toggles panel visibility and ScrollArea renders content', async () => {
    const user = userEvent.setup();
    render(
      <Collapsible>
        <CollapsibleTrigger>Toggle details</CollapsibleTrigger>
        <CollapsibleContent>
          <ScrollArea>Hidden panel body</ScrollArea>
        </CollapsibleContent>
      </Collapsible>,
    );

    const trigger = screen.getByRole('button', { name: 'Toggle details' });
    expect(screen.queryByText('Hidden panel body')).not.toBeInTheDocument();

    await user.click(trigger);
    expect(trigger).toHaveAttribute('data-open', '');
    expect(screen.getByText('Hidden panel body')).toBeInTheDocument();
  });

  it('Tabs switch panels with pointer and ArrowRight key', async () => {
    const user = userEvent.setup();
    render(
      <Tabs defaultValue="first">
        <TabsList aria-label="View options">
          <TabsTrigger value="first">First</TabsTrigger>
          <TabsTrigger value="second">Second</TabsTrigger>
        </TabsList>
        <TabsContent value="first">First content</TabsContent>
        <TabsContent value="second">Second content</TabsContent>
      </Tabs>,
    );

    const firstTab = screen.getByRole('tab', { name: 'First' });
    const secondTab = screen.getByRole('tab', { name: 'Second' });

    expect(firstTab).toHaveAttribute('data-selected', '');
    expect(screen.getByText('First content')).toBeVisible();

    firstTab.focus();
    await user.keyboard('{ArrowRight}');

    expect(secondTab).toHaveFocus();
    expect(secondTab).toHaveAttribute('data-selected', '');
    expect(screen.getByText('Second content')).toBeVisible();
  });

  it('Dialog opens, closes on Escape restoring focus, and closes via footer button', async () => {
    const user = userEvent.setup();
    render(
      <Dialog>
        <DialogTrigger render={<Button type="button" />}>
          Open dialog
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit settings</DialogTitle>
            <DialogDescription>Adjust details here.</DialogDescription>
          </DialogHeader>
          <DialogFooter showCloseButton>
            <DialogClose render={<Button type="button" variant="outline" />}>
              Cancel
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>,
    );

    const trigger = screen.getByRole('button', { name: 'Open dialog' });
    await user.click(trigger);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Edit settings')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    const reopened = await screen.findByRole('dialog');
    await user.click(within(reopened).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });

  it('Sheet opens with side attribute and closes on Escape returning focus', async () => {
    const user = userEvent.setup();
    render(
      <Sheet>
        <SheetTrigger render={<Button type="button" />}>
          Open sheet
        </SheetTrigger>
        <SheetContent side="left">
          <SheetHeader>
            <SheetTitle>Navigation</SheetTitle>
            <SheetDescription>Jump between sections.</SheetDescription>
          </SheetHeader>
          <SheetFooter>
            <SheetClose render={<Button type="button" variant="outline" />}>
              Dismiss
            </SheetClose>
          </SheetFooter>
        </SheetContent>
      </Sheet>,
    );

    const trigger = screen.getByRole('button', { name: 'Open sheet' });
    await user.click(trigger);

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('data-side', 'left');

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });

  it('Tooltip shows on focus and closes on Escape without moving focus', async () => {
    const user = userEvent.setup();
    render(
      <TooltipProvider delay={0}>
        <Tooltip>
          <TooltipTrigger render={<Button type="button" />}>
            Help
          </TooltipTrigger>
          <TooltipContent>Helpful explanation</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    const trigger = screen.getByRole('button', { name: 'Help' });
    await user.tab();
    expect(trigger).toHaveFocus();
    expect(
      await screen.findByRole('tooltip', { name: 'Helpful explanation' }),
    ).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });

  it('HoverCard reveals content on pointer hover', async () => {
    const user = userEvent.setup();
    render(
      <HoverCard delay={0} closeDelay={0}>
        <HoverCardTrigger render={<Button type="button" />}>
          Preview user
        </HoverCardTrigger>
        <HoverCardContent>Account details</HoverCardContent>
      </HoverCard>,
    );

    await user.hover(screen.getByRole('button', { name: 'Preview user' }));
    expect(await screen.findByText('Account details')).toBeInTheDocument();
  });

  it('DropdownMenu supports keyboard selection, checkbox, radio group, and Escape focus return', async () => {
    const user = userEvent.setup();
    const onRun = vi.fn();

    function MenuDemo() {
      const [pinned, setPinned] = React.useState(false);
      const [sort, setSort] = React.useState<'asc' | 'desc'>('asc');
      return (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button type="button" />}>
            Actions
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuGroup>
              <DropdownMenuLabel>General</DropdownMenuLabel>
              <DropdownMenuItem onSelect={onRun}>
                Run script
                <DropdownMenuShortcut>⌘R</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuCheckboxItem
                value="pinned"
                checked={pinned}
                onCheckedChange={(checked) => setPinned(checked === true)}
              >
                Pinned
              </DropdownMenuCheckboxItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup value={sort} onValueChange={setSort}>
              <DropdownMenuRadioItem value="asc">
                Ascending
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="desc">
                Descending
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }

    render(<MenuDemo />);

    const trigger = screen.getByRole('button', { name: 'Actions' });
    await user.click(trigger);
    await screen.findByRole('menu');

    await user.keyboard('{ArrowDown}{Enter}');
    expect(onRun).toHaveBeenCalledOnce();
    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    const menu = await screen.findByRole('menu');
    const pinnedItem = within(menu).getByRole('menuitemcheckbox', {
      name: 'Pinned',
    });
    await user.click(pinnedItem);
    expect(pinnedItem).toHaveAttribute('aria-checked', 'true');

    const descendingItem = within(menu).getByRole('menuitemradio', {
      name: 'Descending',
    });
    await user.click(descendingItem);
    expect(descendingItem).toHaveAttribute('aria-checked', 'true');

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });

  it('OverflowMenu opens from aria-label and triggers OverflowMenuItem onClick', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();

    render(
      <OverflowMenu label="Row actions">
        <OverflowMenuItem destructive onClick={onDelete}>
          Delete item
        </OverflowMenuItem>
      </OverflowMenu>,
    );

    const trigger = screen.getByRole('button', { name: 'Row actions' });
    await user.click(trigger);

    const item = await screen.findByRole('menuitem', { name: 'Delete item' });
    await user.click(item);
    expect(onDelete).toHaveBeenCalledOnce();
  });

  it('Select navigates options via keyboard and restores focus on Escape', async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    const options = [
      { value: 'alpha', label: 'Alpha' },
      { value: 'beta', label: 'Beta' },
    ];

    render(
      <Field>
        <FieldLabel>Region</FieldLabel>
        <Select
          items={options}
          defaultValue="alpha"
          onValueChange={onValueChange}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectLabel>Available</SelectLabel>
              <SelectItem value="alpha">Alpha</SelectItem>
              <SelectSeparator />
              <SelectItem value="beta">Beta</SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>,
    );

    const combobox = screen.getByRole('combobox', { name: 'Region' });
    expect(combobox).toHaveTextContent('Alpha');

    combobox.focus();
    await user.keyboard('{ArrowDown}');
    const listbox = await screen.findByRole('listbox');
    await waitFor(() => {
      expect(
        within(listbox).getByRole('option', { name: 'Alpha' }),
      ).toHaveFocus();
    });
    await user.keyboard('{ArrowDown}{Enter}');

    expect(onValueChange).toHaveBeenCalledWith('beta', expect.anything());
    await waitFor(() => {
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });
    expect(combobox).toHaveTextContent('Beta');

    await user.click(combobox);
    await screen.findByRole('listbox');
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });
    expect(combobox).toHaveFocus();
  });

  it('Command and CommandDialog filter items, show CommandEmpty, and run selections', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();

    render(
      <CommandDialog open>
        <Command onAction={onAction}>
          <CommandInput placeholder="Type command..." />
          <CommandEmpty>No matching commands.</CommandEmpty>
          <CommandList>
            <CommandGroup heading="Actions">
              <CommandItem value="open-file">
                Open File
                <CommandShortcut>⌘O</CommandShortcut>
              </CommandItem>
              <CommandSeparator />
              <CommandItem value="new-branch">New Branch</CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
      </CommandDialog>,
    );

    const input = screen.getByPlaceholderText('Type command...');
    await user.type(input, 'Branch');

    expect(screen.getByText('Open File')).not.toBeVisible();
    expect(screen.getByText('New Branch')).toBeVisible();

    await user.click(screen.getByText('New Branch'));
    expect(onAction).toHaveBeenCalledWith('new-branch', expect.anything());

    await user.clear(input);
    await user.type(input, 'zzzzzz');
    expect(screen.getByText('No matching commands.')).toBeVisible();
  });

  it('agent can snapshot, query, and act across migrated components and ConversationDetailsDialog', async () => {
    const agent = createAgent();
    const providers = [
      { value: 'local', label: '本地沙盒' },
      { value: 'e2b', label: 'E2B 云沙盒' },
    ];
    const mockConversation: Conversation = {
      id: 'conv-agent',
      title: 'Agent test',
      repo: 'ludafa/runko',
      branchName: 'runko/chat-agent',
      sandboxName: 'runko-chat-agent',
      provider: 'e2b',
      status: 'active',
      lastActiveAt: '2026-07-25T10:30:00.000Z',
      queuedMessages: [],
      availableSkills: [],
      turnInProgress: false,
      pendingDecisions: 0,
      createdAt: '2026-07-24T08:00:00.000Z',
    };

    function SettingsPanel() {
      const [name, setName] = React.useState('Apollo');
      const [autoMerge, setAutoMerge] = React.useState(false);
      const [provider, setProvider] = React.useState('local');
      const [tab, setTab] = React.useState('general');

      return (
        <div>
          <Field>
            <FieldLabel>项目名称</FieldLabel>
            <Input
              value={name}
              onValueChange={(next) => {
                setName(next);
              }}
            />
          </Field>

          <Field orientation="horizontal">
            <Checkbox
              checked={autoMerge}
              onCheckedChange={(checked) => {
                setAutoMerge(checked === true);
              }}
            />
            <FieldContent>
              <FieldLabel>启用自动合并</FieldLabel>
              <FieldDescription>构建通过后自动合入目标分支。</FieldDescription>
            </FieldContent>
          </Field>

          <Field>
            <FieldLabel>沙盒类型</FieldLabel>
            <Select
              items={providers}
              value={provider}
              onValueChange={(next) => {
                if (next !== null) {
                  setProvider(next);
                }
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {providers.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Tabs
            value={tab}
            onValueChange={(next) => {
              if (next !== null) {
                setTab(next);
              }
            }}
          >
            <TabsList aria-label="设置分组">
              <TabsTrigger value="general">通用</TabsTrigger>
              <TabsTrigger value="advanced">高级</TabsTrigger>
            </TabsList>
            <TabsContent value="general">通用设置面板</TabsContent>
            <TabsContent value="advanced">高级设置面板</TabsContent>
          </Tabs>

          <Collapsible>
            <CollapsibleTrigger render={<Button type="button" />}>
              展开更多说明
            </CollapsibleTrigger>
            <CollapsibleContent>补充说明文本</CollapsibleContent>
          </Collapsible>

          <ConversationDetailsDialog
            conversation={mockConversation}
            messages={[]}
          />
        </div>
      );
    }

    render(<SettingsPanel />);

    const components = agent
      .snapshot()
      .filter(
        (entry) =>
          !entry.offPage &&
          entry.component !== 'more' &&
          entry.component !== 'closed',
      );

    for (const entry of components) {
      expect(
        entry.label,
        `${entry.component} ${entry.ref} has no name`,
      ).toBeTruthy();
    }

    const labels = components.map((entry) => entry.label);
    for (const expected of [
      '项目名称',
      '启用自动合并',
      '沙盒类型',
      '设置分组',
      '展开更多说明',
    ]) {
      expect(labels, `${expected} is missing from snapshot`).toContain(
        expected,
      );
    }

    const queryResult = await agent.query({ within: '沙盒类型' });
    if ('error' in queryResult) {
      throw new Error(queryResult.error);
    }
    const targetOption = queryResult[0]?.items?.find(
      (item) => item.value === 'e2b',
    );
    expect(targetOption).toBeDefined();

    const actResult = await agent.act({
      steps: [
        { ref: '项目名称', action: 'setValue', args: ['Atlas'] },
        { ref: '启用自动合并', action: 'setChecked', args: [true] },
        {
          ref: '沙盒类型',
          action: 'setValue',
          args: [targetOption!.value],
        },
        { ref: '设置分组', action: 'setValue', args: ['advanced'] },
        { ref: '展开更多说明', action: 'press' },
      ],
    });
    expect(actResult.ok, actResult.error?.message).toBe(true);

    expect(screen.getByLabelText<HTMLInputElement>('项目名称').value).toBe(
      'Atlas',
    );
    expect(
      screen.getByRole('checkbox', { name: '启用自动合并' }),
    ).toHaveAttribute('aria-checked', 'true');
    expect(
      screen.getByRole('combobox', { name: '沙盒类型' }),
    ).toHaveTextContent('E2B 云沙盒');
    expect(screen.getByText('高级设置面板')).toBeVisible();
    expect(screen.getByText('补充说明文本')).toBeVisible();

    const dialogTriggerEntry = components.find(
      (entry) => entry.label === '会话详情' && entry.actions.includes('press'),
    );
    expect(dialogTriggerEntry).toBeDefined();

    const openDialogResult = await agent.act({
      steps: [{ ref: dialogTriggerEntry!.ref, action: 'press' }],
    });
    expect(openDialogResult.ok, openDialogResult.error?.message).toBe(true);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('ludafa/runko')).toBeInTheDocument();

    const dialogSnapshot = agent
      .snapshot()
      .filter(
        (entry) =>
          !entry.offPage &&
          entry.component !== 'more' &&
          entry.component !== 'closed',
      );
    for (const entry of dialogSnapshot) {
      expect(
        entry.label,
        `${entry.component} ${entry.ref} in dialog has no name`,
      ).toBeTruthy();
    }

    const switchTabResult = await agent.act({
      steps: [{ ref: '会话详情视图', action: 'setValue', args: ['stats'] }],
    });
    expect(switchTabResult.ok, switchTabResult.error?.message).toBe(true);
    expect(
      within(dialog).getByText('这个会话还没有跑完过一轮。'),
    ).toBeInTheDocument();
  });
});
