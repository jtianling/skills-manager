import { validateAgentScope } from '../utils/agent-scope.js';
import { Command } from 'commander';
import { SKILLS_MANAGER_DIR } from '../constants.js';
import { SkillsService, filterByTargetAgents, skillMatchesAgents, readSkillTargetAgents } from '../services/skills.js';
import {
  DeploymentManifestService,
  skillToKey,
  type DeploymentManifest,
} from '../services/deployment-manifest.js';
import { DeploymentsRegistryService } from '../services/deployments-registry.js';
import { GroupsService } from '../services/groups.js';
import { DeploymentScanner } from '../services/scanner.js';
import { Deployer } from '../services/deployer.js';
import { rollbackInstall } from '../services/rollback.js';
import { installSource } from './install.js';
import { installFromRegistry } from './install-registry.js';
import { memberToSkillName, resolveCollectionMembers } from './install-collection.js';
import { AddOptions, SkillInfo, ToolName, collect } from '../types.js';
import {
  buildSourceGroupedChoices,
  loadGroupsData,
  resolveTargetAgents,
  type VirtualGroupsData,
} from '../utils/prompts.js';
import { interactiveCheckbox } from '../utils/interactive-select.js';
import { resolveSkillByName } from '../utils/skill-resolve.js';
import { TOOL_CONFIGS } from '../tools/configs.js';
import { ensureSetup } from './setup.js';
import { detectArgFormat, findRepoInCentralRepository } from '../utils/repo-lookup.js';
import { jsonOutput, jsonError } from '../utils/json-output.js';
import { readManifest } from '../services/manifest.js';
import { parseDependencyIdentifier } from '../services/dependency.js';

async function promptSkillsFromRepo(
  repoSkills: SkillInfo[],
  deployedSkillNames: string[],
  groupsData?: VirtualGroupsData,
): Promise<string[]> {
  const choices = buildSourceGroupedChoices(repoSkills, groupsData ?? {}, {
    getChecked: (skill) => deployedSkillNames.includes(skill.name) ? true : undefined,
    getLocked: (skill) => deployedSkillNames.includes(skill.name) ? true : undefined,
    getSuffix: (skill) => deployedSkillNames.includes(skill.name)
      ? '[deployed]'
      : undefined,
  });

  return interactiveCheckbox({
    message: 'Select skills to add (use deploy/remove to remove):',
    choices,
    pageSize: 15,
  });
}

async function deploySkills(
  skillNames: string[],
  skillsService: SkillsService,
  deployer: Deployer,
  scanner: DeploymentScanner,
  deployMode: 'link' | 'copy',
  json?: boolean,
  selectedAgents?: ToolName[],
): Promise<Array<{ name: string; mode: string }>> {
  const deployedSkills = scanner.getDeployedSkills();
  const deployedNames = new Set(deployedSkills.map((s) => s.name));
  const results: Array<{ name: string; mode: string }> = [];

  for (const name of skillNames) {
    if (deployedNames.has(name)) continue;

    const skill = skillsService.getSkillByName(name);
    if (!skill) {
      if (!json) console.log(`  ⚠ ${name} (not found in central repository)`);
      continue;
    }

    deployer.deploySkill(skill, deployMode, selectedAgents);
    results.push({ name: skill.name, mode: deployMode === 'link' ? 'linked' : 'copied' });
    if (!json) console.log(`  ✓ ${skill.name} (${deployMode === 'link' ? 'linked' : 'copied'})`);

    // Deploy dependencies
    const depResults = await deployDependencies(
      skill.path, skillsService, deployer, scanner, deployMode, json, selectedAgents,
    );
    results.push(...depResults);
  }

  return results;
}

async function deployDependencies(
  skillPath: string,
  skillsService: SkillsService,
  deployer: Deployer,
  scanner: DeploymentScanner,
  deployMode: 'link' | 'copy',
  json?: boolean,
  selectedAgents?: ToolName[],
  visited: Set<string> = new Set(),
): Promise<Array<{ name: string; mode: string }>> {
  const manifest = readManifest(skillPath);
  if (!manifest?.dependencies || manifest.dependencies.length === 0) return [];

  const deployedNames = new Set(scanner.getDeployedSkills().map((s) => s.name));
  const results: Array<{ name: string; mode: string }> = [];
  const missing: string[] = [];

  for (const dep of manifest.dependencies) {
    const parsed = parseDependencyIdentifier(dep);
    const depName = parsed.type === 'registry'
      ? parsed.packageName
      : parsed.type === 'github-skill'
        ? parsed.skillName
        : `${parsed.owner}/${parsed.repo}`;

    if (visited.has(dep) || deployedNames.has(depName)) continue;
    visited.add(dep);

    const skill = skillsService.getSkillByName(depName);

    if (!skill) {
      missing.push(dep);
      continue;
    }

    if (!deployedNames.has(skill.name)) {
      deployer.deploySkill(skill, deployMode, selectedAgents);
      deployedNames.add(skill.name);
      results.push({ name: skill.name, mode: deployMode === 'link' ? 'linked' : 'copied' });
      if (!json) console.log(`  ✓ ${skill.name} (dependency, ${deployMode === 'link' ? 'linked' : 'copied'})`);
    }

    // Recurse into dependency's dependencies
    const subResults = await deployDependencies(
      skill.path, skillsService, deployer, scanner, deployMode, json, selectedAgents, visited,
    );
    results.push(...subResults);
  }

  if (missing.length > 0 && !json) {
    console.log(`\n  Dependencies not installed: ${missing.join(', ')}`);
    console.log(`  Run: skillsmgr install <source> to install them first.`);
  }

  return results;
}

async function deploySkillsGlobal(
  skillNames: string[],
  skillsService: SkillsService,
  deployer: Deployer,
  agents: ToolName[],
  deployMode: 'link' | 'copy',
  json?: boolean,
): Promise<Array<{ name: string; mode: string }>> {
  const results: Array<{ name: string; mode: string }> = [];

  for (const name of skillNames) {
    const skill = skillsService.getSkillByName(name);
    if (!skill) {
      if (!json) console.log(`  ⚠ ${name} (not found in central repository)`);
      continue;
    }

    deployer.deploySkillGlobal(skill, agents, deployMode);
    results.push({ name: skill.name, mode: deployMode === 'link' ? 'linked' : 'copied' });
  }

  return results;
}

function recordAddDeployment(
  deployedSkills: SkillInfo[],
  deployMode: 'link' | 'copy',
): void {
  if (deployedSkills.length === 0) return;
  try {
    const projectRoot = process.cwd();
    const manifestService = new DeploymentManifestService();
    let prev: DeploymentManifest | null = null;
    try {
      prev = manifestService.readManifest(projectRoot);
    } catch {
      // ignore corrupt; will overwrite below
    }
    const newKeys = deployedSkills.map((s) => skillToKey(s));
    const previousPinned = prev?.pinnedSkills ?? [];
    const mergedPinned = Array.from(new Set([...previousPinned, ...newKeys]));
    const merged = manifestService.mergeForDeploy(prev, {
      mode: deployMode,
      followGroups: prev?.followGroups ?? [],
      pinnedSkills: mergedPinned,
    });
    manifestService.writeManifest(projectRoot, merged);
    new DeploymentsRegistryService().recordDeploy(projectRoot, {
      mode: merged.mode,
      followGroups: merged.followGroups,
      pinnedSkills: merged.pinnedSkills,
      lastDeployedAt: merged.deployedAt,
    });
  } catch (e) {
    console.warn(`⚠ Failed to update deployment manifest: ${(e as Error).message}`);
  }
}

function ensureSymlinkBridges(
  selectedAgents: string[],
  deployer: Deployer,
): void {
  const agentsSelected = selectedAgents.includes('agents-skills-standard');
  const nonNativeAgents = selectedAgents.filter((t) => t !== 'agents-skills-standard');

  if (!agentsSelected && nonNativeAgents.length === 0) return;

  const processedDirs = new Set<string>();
  for (const agentName of nonNativeAgents) {
    const config = TOOL_CONFIGS[agentName as keyof typeof TOOL_CONFIGS];
    if (!config || config.native || !config.symlinkDir) continue;
    if (processedDirs.has(config.symlinkDir)) continue;
    processedDirs.add(config.symlinkDir);

    const created = deployer.createSymlinkBridge(config);
    if (created) {
      console.log(`${config.displayName}: symlink ${config.symlinkDir} → .agents/skills`);
    }
  }
}

function skillHasCompanions(skill: SkillInfo): boolean {
  const manifest = readManifest(skill.path);
  return Boolean(manifest?.companions && manifest.companions.length > 0);
}

async function augmentDeployedSkillAgents(
  skill: SkillInfo,
  options: AddOptions,
  scanner: DeploymentScanner,
  deployer: Deployer,
): Promise<void> {
  const selectedAgents = await resolveTargetAgents(
    options,
    () => scanner.getConfiguredTools(),
    false,
    { lockConfigured: true },
  );
  const deployMode = options.copy ? 'copy' : 'link';

  if (skillHasCompanions(skill)) {
    deployer.deploySkill(skill, deployMode, selectedAgents);
  }

  ensureSymlinkBridges(selectedAgents, deployer);

  if (options.json) {
    jsonOutput({ deployed: [{ name: skill.name, agents: selectedAgents }] });
  } else {
    console.log(`  · ${skill.name} (already deployed; ensured agents)`);
  }
}

async function handleSkillName(
  name: string,
  options: AddOptions,
  skillsService: SkillsService,
  scanner: DeploymentScanner,
  deployer: Deployer,
): Promise<void> {
  const allSkills = skillsService.getAllSkills();
  const skill = await resolveSkillByName(name, allSkills);

  if (!skill) {
    const groupsService = new GroupsService();
    if (groupsService.getGroup(name)) {
      await handleGroupBatchDeploy(name, { ...options, all: true }, scanner, deployer);
      return;
    }

    const message = `Skill or group '${name}' not found. Use 'skillsmgr search ${name}' to look it up, or 'skillsmgr install <owner/repo|url|path>' to install from a remote source first.`;
    if (options.json) {
      jsonError(message, 'NOT_FOUND');
    } else {
      console.error(`Error: ${message}`);
    }
    process.exit(1);
  }

  if (options.global) {
    const selectedAgents = await resolveTargetAgents(options, () => scanner.getConfiguredTools(), true);
    const deployMode = options.copy ? 'copy' : 'link';
    deployer.deploySkillGlobal(skill, selectedAgents, deployMode);
    return;
  }

  const existingSkills = scanner.getDeployedSkills();
  const alreadyExists = existingSkills.some((s) => s.name === skill.name);

  if (alreadyExists) {
    await augmentDeployedSkillAgents(skill, options, scanner, deployer);
    return;
  }

  const selectedAgents = await resolveTargetAgents(options, () => scanner.getConfiguredTools());
  if (!skillMatchesAgents(skill, selectedAgents)) {
    const target = readSkillTargetAgents(skill.path) ?? [];
    const message = `Skill '${skill.name}' targetAgents [${target.join(', ')}] does not include any of selected agents [${selectedAgents.join(', ')}].`;
    if (options.json) {
      jsonError(message, 'TARGET_AGENTS_MISMATCH');
    } else {
      console.error(`Error: ${message}`);
    }
    process.exit(1);
  }
  const deployMode = options.copy ? 'copy' : 'link';

  deployer.deploySkill(skill, deployMode, selectedAgents);
  if (!options.json) {
    console.log(`  ✓ ${skill.name} (${deployMode === 'link' ? 'linked' : 'copied'})`);
  }

  recordAddDeployment([skill], deployMode);

  // Deploy dependencies
  const depResults = await deployDependencies(
    skill.path, skillsService, deployer, scanner, deployMode, options.json, selectedAgents,
  );

  if (options.json) {
    const allDeployed = [
      { name: skill.name, agents: selectedAgents, mode: deployMode === 'link' ? 'linked' : 'copied' },
      ...depResults.map((r) => ({ name: r.name, agents: selectedAgents, mode: r.mode })),
    ];
    jsonOutput({ deployed: allDeployed });
  }

  ensureSymlinkBridges(selectedAgents, deployer);
}

async function handleOwnerRepo(
  ownerRepo: string,
  options: AddOptions,
  skillsService: SkillsService,
  scanner: DeploymentScanner,
  deployer: Deployer,
): Promise<void> {
  const repoSkills = findRepoInCentralRepository(ownerRepo, skillsService);

  if (repoSkills) {
    if (options.skill && options.skill.length > 0) {
      const missing = options.skill.filter(
        (name) => !repoSkills.some((s) => s.name === name),
      );
      if (missing.length > 0) {
        await handleRemoteInstallAndDeploy(ownerRepo, options, scanner, deployer);
        return;
      }
    }
    await handleRepoSkillSelection(repoSkills, options, skillsService, scanner, deployer);
    return;
  }

  // Not found in central repo — install from remote
  await handleRemoteInstallAndDeploy(ownerRepo, options, scanner, deployer);
}

async function handleUrl(
  url: string,
  options: AddOptions,
  scanner: DeploymentScanner,
  deployer: Deployer,
): Promise<void> {
  await handleRemoteInstallAndDeploy(url, options, scanner, deployer);
}

function filterSkillsByFlag(
  repoSkills: SkillInfo[],
  skillFilter: string[],
): string[] {
  for (const name of skillFilter) {
    if (!repoSkills.some((s) => s.name === name)) {
      console.log(`Skill '${name}' not found.`);
      process.exit(1);
    }
  }
  return skillFilter;
}

async function handleRepoSkillSelection(
  repoSkills: SkillInfo[],
  options: AddOptions,
  skillsService: SkillsService,
  scanner: DeploymentScanner,
  deployer: Deployer,
): Promise<void> {
  const deployedNames = scanner.getDeployedSkills().map((s) => s.name);

  const allDeployed = !(options.skill && options.skill.length > 0)
    && repoSkills.every((s) => deployedNames.includes(s.name));

  const selectedAgents = await resolveTargetAgents(
    options,
    () => scanner.getConfiguredTools(),
    options.global,
    allDeployed && !options.global ? { lockConfigured: true } : undefined,
  );

  if (allDeployed && !options.global) {
    ensureSymlinkBridges(selectedAgents, deployer);
    if (!options.json) console.log('All skills from this source are already deployed.');
    return;
  }

  if (options.skill && options.skill.length > 0) {
    enforceTargetAgentsForExplicit(options.skill, repoSkills, selectedAgents, options.json);
  }

  const filteredCandidates = options.global
    ? repoSkills
    : filterByTargetAgents(repoSkills, selectedAgents);

  const groupsData = loadGroupsData(new GroupsService());
  const selectedNames = (options.skill && options.skill.length > 0)
    ? filterSkillsByFlag(repoSkills, options.skill)
    : options.all
      ? filteredCandidates.map((s) => s.name)
      : await promptSkillsFromRepo(filteredCandidates, options.global ? [] : deployedNames, groupsData);
  const newSkills = options.global
    ? selectedNames
    : selectedNames.filter((n) => !deployedNames.includes(n));

  if (newSkills.length === 0) {
    if (!options.global) ensureSymlinkBridges(selectedAgents, deployer);
    if (!options.json) console.log('No new skills selected.');
    return;
  }

  const deployMode = options.copy ? 'copy' : 'link';

  if (options.global) {
    const results = await deploySkillsGlobal(newSkills, skillsService, deployer, selectedAgents, deployMode, options.json);
    if (options.json) {
      jsonOutput({
        deployed: results.map((r) => ({ name: r.name, agents: selectedAgents, mode: r.mode })),
      });
    }
    return;
  }

  const results = await deploySkills(newSkills, skillsService, deployer, scanner, deployMode, options.json, selectedAgents);
  recordAddDeployment(
    skillsService.getSkillsByNames(results.map((r) => r.name)),
    deployMode,
  );
  if (options.json) {
    jsonOutput({
      deployed: results.map((r) => ({ name: r.name, agents: selectedAgents, mode: r.mode })),
    });
    return;
  }
  ensureSymlinkBridges(selectedAgents, deployer);
}

function enforceTargetAgentsForExplicit(
  explicitNames: string[],
  candidates: SkillInfo[],
  selectedAgents: string[] | undefined,
  json?: boolean,
): void {
  const agents = selectedAgents ?? [];
  for (const name of explicitNames) {
    const skill = candidates.find((s) => s.name === name);
    if (!skill) continue;
    if (!skillMatchesAgents(skill, agents)) {
      const target = readSkillTargetAgents(skill.path) ?? [];
      const message = `Skill '${name}' targetAgents [${target.join(', ')}] does not include any of selected agents [${agents.join(', ')}].`;
      if (json) {
        jsonError(message, 'TARGET_AGENTS_MISMATCH');
      } else {
        console.error(`Error: ${message}`);
      }
      process.exit(1);
    }
  }
}

async function handleRemoteInstallAndDeploy(
  source: string,
  options: AddOptions,
  scanner: DeploymentScanner,
  deployer: Deployer,
): Promise<void> {
  let installResult;
  try {
    installResult = await installSource(source, {
      all: !(options.skill && options.skill.length > 0),
      skill: options.skill,
    });
  } catch (error) {
    if (error instanceof Error) {
      if (options.json) {
        jsonError(error.message, 'INSTALL_ERROR');
      } else {
        console.error(`Error: ${error.message}`);
      }
    }
    process.exit(1);
  }

  const rollback = () => {
    if (installResult.alreadyInstalled) {
      // The package was already on disk before this command ran;
      // there is nothing to roll back and removing it would destroy
      // a previously valid install.
      return;
    }
    rollbackInstall(
      installResult.basePath,
      installResult.sourceKey,
      installResult.installedPaths,
      installResult.sourceKeys,
    );
  };

  let selectedAgents: ToolName[];
  try {
    selectedAgents = await resolveTargetAgents(
      options,
      () => scanner.getConfiguredTools(),
      options.global,
    );
  } catch {
    rollback();
    return;
  }

  // Re-read skills after install
  const freshSkillsService = new SkillsService(SKILLS_MANAGER_DIR);
  const allSkills = freshSkillsService.getAllSkills();
  const installedPaths = installResult.installedPaths ?? (installResult.basePath ? [installResult.basePath] : []);
  if (installedPaths.length === 0) {
    return;
  }

  const installedSkills = allSkills.filter((skill) =>
    installedPaths.some((installedPath) => skill.path === installedPath || skill.path.startsWith(`${installedPath}/`))
  );

  if (installedSkills.length === 0) {
    if (options.json) {
      jsonError('No skills found after installation.', 'NO_SKILLS_FOUND');
    } else {
      console.log('No skills found after installation.');
    }
    rollback();
    process.exit(1);
  }

  const deployedNames = scanner.getDeployedSkills().map((s) => s.name);
  const groupsData = loadGroupsData(new GroupsService());

  if (options.skill && options.skill.length > 0) {
    try {
      enforceTargetAgentsForExplicit(options.skill, installedSkills, selectedAgents, options.json);
    } catch (e) {
      rollback();
      throw e;
    }
  }
  const filteredInstalled = options.global
    ? installedSkills
    : filterByTargetAgents(installedSkills, selectedAgents);

  let selectedNames: string[];
  try {
    selectedNames = (options.skill && options.skill.length > 0)
      ? filterSkillsByFlag(installedSkills, options.skill)
      : options.all
        ? filteredInstalled.map((s) => s.name)
        : await promptSkillsFromRepo(filteredInstalled, options.global ? [] : deployedNames, groupsData);
  } catch {
    rollback();
    return;
  }

  const newSkills = options.global
    ? selectedNames
    : selectedNames.filter((n) => !deployedNames.includes(n));

  if (newSkills.length === 0) {
    // Already deployed — make sure agent symlink bridges still exist
    // so newcomers (e.g. .claude/skills) get linked even when no skill
    // needs (re)deploying.
    rollback();
    if (!options.json) {
      ensureSymlinkBridges(selectedAgents, deployer);
      console.log('All target skills are already deployed.');
    }
    return;
  }

  const deployMode = options.copy ? 'copy' : 'link';

  try {
    if (options.global) {
      const results = await deploySkillsGlobal(newSkills, freshSkillsService, deployer, selectedAgents, deployMode, options.json);
      if (options.json) {
        jsonOutput({
          deployed: results.map((r) => ({ name: r.name, agents: selectedAgents, mode: r.mode })),
        });
      }
    } else {
      const results = await deploySkills(newSkills, freshSkillsService, deployer, scanner, deployMode, options.json, selectedAgents);
      recordAddDeployment(
        freshSkillsService.getSkillsByNames(results.map((r) => r.name)),
        deployMode,
      );
      if (options.json) {
        jsonOutput({
          deployed: results.map((r) => ({ name: r.name, agents: selectedAgents, mode: r.mode })),
        });
      } else {
        ensureSymlinkBridges(selectedAgents, deployer);
      }
    }
  } catch (error) {
    rollback();
    throw error;
  }
}

async function handleGroupBatchDeploy(
  groupName: string,
  options: AddOptions,
  scanner: DeploymentScanner,
  deployer: Deployer,
): Promise<void> {
  const groupsService = new GroupsService();
  const group = groupsService.getGroup(groupName);
  const skillKeys = group ? groupsService.getGroupMembers(groupName) : null;

  if (!skillKeys || skillKeys.length === 0) {
    if (options.json) {
      jsonError(`No skills found in group '${groupName}'.`, 'GROUP_NOT_FOUND');
    } else {
      console.log(`No skills found in group '${groupName}'.`);
    }
    return process.exit(1);
  }

  const skillsService = new SkillsService(SKILLS_MANAGER_DIR);
  const allSkills = skillsService.getAllSkills();

  const groupSkills: SkillInfo[] = [];
  for (const key of skillKeys) {
    const match = allSkills.find((s) => `${s.source}/${s.name}` === key);
    if (match) {
      groupSkills.push(match);
    } else {
      if (!options.json) console.log(`Skill '${key}' not found, skipping.`);
    }
  }

  if (groupSkills.length === 0) {
    if (options.json) {
      jsonError(`No valid skills found in group '${groupName}'.`, 'GROUP_EMPTY');
    } else {
      console.log(`No valid skills found in group '${groupName}'.`);
    }
    return process.exit(1);
  }

  const selectedAgents = await resolveTargetAgents(
    options,
    () => scanner.getConfiguredTools(),
    options.global,
  );

  const deployedNames = scanner.getDeployedSkills().map((s) => s.name);
  const groupsData = loadGroupsData(groupsService);
  const filteredGroupSkills = options.global
    ? groupSkills
    : filterByTargetAgents(groupSkills, selectedAgents);
  const selectedNames = options.all
    ? filteredGroupSkills.map((s) => s.name)
    : await promptSkillsFromRepo(filteredGroupSkills, options.global ? [] : deployedNames, groupsData);
  const newSkills = options.global
    ? selectedNames
    : selectedNames.filter((n) => !deployedNames.includes(n));

  if (newSkills.length === 0) {
    if (!options.json) console.log('No new skills selected.');
    return;
  }

  const deployMode = options.copy ? 'copy' : 'link';

  if (options.global) {
    const results = await deploySkillsGlobal(newSkills, skillsService, deployer, selectedAgents, deployMode, options.json);
    if (options.json) {
      jsonOutput({
        deployed: results.map((r) => ({ name: r.name, agents: selectedAgents, mode: r.mode })),
      });
    }
    return;
  }

  const results = await deploySkills(newSkills, skillsService, deployer, scanner, deployMode, options.json, selectedAgents);
  recordAddDeployment(
    skillsService.getSkillsByNames(results.map((r) => r.name)),
    deployMode,
  );
  if (options.json) {
    jsonOutput({
      deployed: results.map((r) => ({ name: r.name, agents: selectedAgents, mode: r.mode })),
    });
    return;
  }
  ensureSymlinkBridges(selectedAgents, deployer);
}

async function executeAddFromCollection(ref: string, options: AddOptions): Promise<void> {
  await ensureSetup();

  let resolved;
  try {
    resolved = await resolveCollectionMembers(ref);
  } catch (e) {
    console.error(`Error: ${(e as Error).message}`);
    process.exit(1);
  }

  for (const w of resolved.warnings) {
    console.log(`⚠ [${w.kind}] ${w.detail}`);
  }

  if (resolved.members.length === 0) {
    console.log(`Collection '${resolved.normalizedRef}' is empty.`);
    return;
  }

  console.log(`\nSkills from '${resolved.normalizedRef}' (${resolved.members.length}):`);
  for (const m of resolved.members) {
    const v = m.pinnedVersion ? `@${m.pinnedVersion}` : '';
    console.log(`  ${m.packageName}${v}`);
  }

  // Install each member from registry (idempotent — will skip if already installed via existing overwrite flow when --all)
  const installOptions = { ...options, all: true };
  const installedNames: string[] = [];

  for (const member of resolved.members) {
    console.log(`\n=== Installing ${member.packageName}${member.pinnedVersion ? `@${member.pinnedVersion}` : ''} ===`);
    try {
      await installFromRegistry(
        {
          type: 'registry',
          packageName: member.packageName,
          requestedVersion: member.pinnedVersion ?? undefined,
        },
        installOptions,
      );
      installedNames.push(memberToSkillName(member.packageName));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to install ${member.packageName}: ${message}`);
    }
  }

  if (installedNames.length === 0) {
    console.log('No skills available to deploy.');
    return;
  }

  // Deploy installed skills
  const skillsService = new SkillsService(SKILLS_MANAGER_DIR);
  const scanner = new DeploymentScanner(process.cwd(), SKILLS_MANAGER_DIR);
  const deployer = new Deployer(process.cwd());

  const selectedAgents = await resolveTargetAgents(
    options,
    () => scanner.getConfiguredTools(),
    options.global,
  );
  const deployMode = options.copy ? 'copy' : 'link';

  console.log(`\nDeploying to [${selectedAgents.join(', ')}]...`);
  const deployResults = options.global
    ? await deploySkillsGlobal(
      installedNames, skillsService, deployer, selectedAgents, deployMode, options.json,
    )
    : await deploySkills(
      installedNames, skillsService, deployer, scanner, deployMode, options.json,
    );

  if (!options.global) ensureSymlinkBridges(selectedAgents, deployer);

  if (options.json) {
    jsonOutput({
      collection: resolved.normalizedRef,
      members: resolved.members,
      deployed: deployResults.map((r) => ({ name: r.name, agents: selectedAgents, mode: r.mode })),
      warnings: resolved.warnings,
    });
  }
}

export async function executeAdd(
  arg: string | undefined,
  options: AddOptions
): Promise<void> {
  validateAgentScope(options);
  if (options.json || options.y) {
    if (!options.all) options.all = true;
    if (!options.agent?.length && !options.sameAgents) options.sameAgents = true;
  }

  if (options.from) {
    if (arg) {
      console.log('Cannot use --from with a skill argument.');
      process.exit(1);
    }
    await executeAddFromCollection(options.from, options);
    return;
  }

  if (options.group && arg) {
    console.log('Cannot use --group with a skill argument.');
    process.exit(1);
  }

  // --group batch deploy
  if (options.group) {
    await ensureSetup();
    const scanner = new DeploymentScanner(process.cwd(), SKILLS_MANAGER_DIR);
    const deployer = new Deployer(process.cwd());
    await handleGroupBatchDeploy(options.group, options, scanner, deployer);
    return;
  }

  // No argument → add-only flow (locked deployed skills, only new additions)
  if (!arg) {
    await ensureSetup();
    const skillsService = new SkillsService(SKILLS_MANAGER_DIR);
    const scanner = new DeploymentScanner(process.cwd(), SKILLS_MANAGER_DIR);
    const deployer = new Deployer(process.cwd());
    const allSkills = skillsService.getAllSkills();
    await handleRepoSkillSelection(allSkills, options, skillsService, scanner, deployer);
    return;
  }

  await ensureSetup();

  const skillsService = new SkillsService(SKILLS_MANAGER_DIR);
  const scanner = new DeploymentScanner(process.cwd(), SKILLS_MANAGER_DIR);
  const deployer = new Deployer(process.cwd());

  const format = detectArgFormat(arg);

  switch (format) {
    case 'skill-name':
      await handleSkillName(arg, options, skillsService, scanner, deployer);
      break;
    case 'owner-repo':
      await handleOwnerRepo(arg, options, skillsService, scanner, deployer);
      break;
    case 'install-source':
      await handleUrl(arg, options, scanner, deployer);
      break;
  }
}

export const addCommand = new Command('add')
  .description(
    'Add a skill to the project (or globally with -g). ' +
      "Candidates are filtered by each skill's 'targetAgents' against the " +
      'selected agent set; skills declaring companions deploy those extra ' +
      'files automatically (see `skillsmgr --help` for skill.json details).',
  )
  .argument('[arg]', 'Skill name, owner/repo, or URL')
  .option('--all', 'Add all skills without prompting')
  .option('-y', 'Skip all prompts (implies --all --same-agents)')
  .option('--copy', 'Copy files instead of creating symlinks')
  .option('-a, --agent <name>', 'Target agent (repeatable)', collect, [])
  .option('-g, --global', 'Install globally to agent user-level directories')
  .option('--group <name>', 'Batch deploy all skills from a group')
  .option('-s, --skill <name>', 'Specific skill to add (repeatable)', collect, [])
  .option('--same-agents', 'Use currently configured agents')
  .option('--from <ref>', 'Install and deploy all skills from a collection (e.g. @alice/kit)')
  .option('--json', 'Output as JSON (implies --all)')
  .action(async (arg: string | undefined, options: AddOptions) => {
    await executeAdd(arg, options);
  });
