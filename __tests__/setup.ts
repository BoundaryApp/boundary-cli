import { beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';

// Point the user-level config dir at an empty temp dir for each test file, so
// no test reads the real ~/.config/boundary. Tests may override XDG_CONFIG_HOME.
const defaultXdgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-test-xdg-'));
process.env['XDG_CONFIG_HOME'] = defaultXdgDir;

// Fake ssh scripts stand in for the real client; keep connection reuse's options out of their args.
process.env['BOUNDARY_SSH_MULTIPLEX'] = '0';

// Mock the database module with a simple working mock
vi.mock('../src/db/connection.js', () => ({
  db: {
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined)
    }),
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockImplementation((condition) => {
          // Return different data based on the condition
          if (condition && condition.toString().includes('available')) {
            return Promise.resolve([
              { id: '1', provider: 'vultr', region: 'ewr', ip: '1.2.3.4', status: 'available', created_at: Date.now() }
            ]);
          }
          if (condition && condition.toString().includes('released_at')) {
            return Promise.resolve([
              { id: '1', provider: 'vultr', region: 'ewr', ip: '1.2.3.4', status: 'available', released_at: Date.now() - 10 * 24 * 60 * 60 * 1000, created_at: Date.now() - 20 * 24 * 60 * 60 * 1000 }
            ]);
          }
          // Default return for list operations
          return Promise.resolve([
            { id: '1', provider: 'vultr', region: 'ewr', ip: '1.2.3.4', status: 'available', created_at: Date.now() },
            { id: '2', provider: 'vultr', region: 'ewr', ip: '1.2.3.5', status: 'in_use', created_at: Date.now() }
          ]);
        })
      })
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined)
      })
    }),
    delete: vi.fn().mockResolvedValue(undefined)
  },
  isDatabaseInitialized: () => true,
  hasMigrationFiles: () => true,
  generateMigrationsIfNeeded: vi.fn(),
  runMigrations: vi.fn(),
  initializeDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  checkDatabaseHealth: () => true
}));

// Setup test environment
beforeAll(async () => {
  // Create test projects directory structure
  const testProjectsDir = path.join(process.cwd(), 'projects');
  await fs.ensureDir(testProjectsDir);
  
  // Create test project structure
  const testProjectDir = path.join(testProjectsDir, 'test-project');
  await fs.ensureDir(testProjectDir);
  await fs.ensureDir(path.join(testProjectDir, 'dev'));
  await fs.ensureDir(path.join(testProjectDir, 'staging'));
  await fs.ensureDir(path.join(testProjectDir, 'production'));
  await fs.ensureDir(path.join(testProjectDir, 'user_data'));
  
  // Create test infrastructure config
  const testConfig = {
    infrastructure: {
      compute: {
        ubuntu_version: "24.04",
        vcpus: 2,
        ram_gb: 8,
        disk_gb: 20
      },
      storage: {
        external_volume: {
          enabled: false,
          size_gb: 80,
          mount_directory: "/mnt/test_volume"
        }
      },
      access: {
        ssh_public_key: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ... test-key"
      },
      networking: {
        domains: [
          "test.example.com",
          "api.test.example.com"
        ]
      },
      initialization: {
        startup_script: "#!/bin/bash\necho 'Test setup complete'"
      }
    }
  };
  
  await fs.writeJson(path.join(testProjectDir, 'dev', 'infrastructure-config.json'), testConfig, { spaces: 2 });
  await fs.writeJson(path.join(testProjectDir, 'staging', 'infrastructure-config.json'), testConfig, { spaces: 2 });
  await fs.writeJson(path.join(testProjectDir, 'production', 'infrastructure-config.json'), testConfig, { spaces: 2 });
  
  // Create test user_data script
  const testUserData = `#!/bin/bash
echo "Test user data script"
echo "Project: {{project_name}}"
echo "Environment: {{environment}}"
echo "Provider: {{cloud_provider}}"
echo "Test setup complete" > /var/log/test-complete.marker
`;
  
  await fs.writeFile(path.join(testProjectDir, 'user_data', 'user_data.tftpl'), testUserData);
  
  // Create root-level .env files
  const rootEnvContent = `# Global variables for all projects and environments
TF_VAR_cloudflare_api_token=test-cloudflare-token
TF_VAR_cloudflare_zone_id=test-zone-id
TF_VAR_ssh_public_key=ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ... test-key
`;
  await fs.writeFile(path.join(process.cwd(), '.env'), rootEnvContent);
  
  // Create root-level provider-specific .env files (only if they don't exist)
  const rootAwsEnvContent = `# Global AWS credentials for all projects
TF_VAR_aws_access_key_id=test-access-key
TF_VAR_aws_secret_access_key=test-secret-key
TF_VAR_aws_region=us-west-2
`;
  const rootAwsEnvPath = path.join(process.cwd(), '.env.aws.test');
  await fs.writeFile(rootAwsEnvPath, rootAwsEnvContent);
  
  const rootVultrEnvContent = `# Global Vultr credentials for all projects
TF_VAR_vultr_api_key=test-vultr-api-key
TF_VAR_vultr_region=ewr
`;
  const rootVultrEnvPath = path.join(process.cwd(), '.env.vultr.test');
  await fs.writeFile(rootVultrEnvPath, rootVultrEnvContent);
  
  // Create project-level .env files
  const projectEnvContent = `# Project-level variables for test-project
TF_VAR_project_name=test-project
TF_VAR_default_region=ewr
`;
  await fs.writeFile(path.join(testProjectDir, '.env'), projectEnvContent);
  
  const projectVultrEnvContent = `# Project-level Vultr credentials for test-project
TF_VAR_vultr_api_key=test-project-vultr-key
TF_VAR_vultr_plan=vc2-2c-2gb
`;
  await fs.writeFile(path.join(testProjectDir, '.env.vultr'), projectVultrEnvContent);
  
  // Create environment-specific .env files
  const devEnvContent = `# Environment-specific variables for dev
TF_VAR_environment=dev
TF_VAR_instance_count=1
TF_VAR_disk_size_gb=20
`;
  await fs.writeFile(path.join(testProjectDir, 'dev', '.env'), devEnvContent);
  
  const devVultrEnvContent = `# Environment-specific Vultr credentials for dev
TF_VAR_vultr_api_key=test-dev-vultr-key
TF_VAR_vultr_plan=vc2-1c-1gb
`;
  await fs.writeFile(path.join(testProjectDir, 'dev', '.env.vultr'), devVultrEnvContent);
  
  const stagingEnvContent = `# Environment-specific variables for staging
TF_VAR_environment=staging
TF_VAR_instance_count=2
TF_VAR_disk_size_gb=50
`;
  await fs.writeFile(path.join(testProjectDir, 'staging', '.env'), stagingEnvContent);
  
  const productionEnvContent = `# Environment-specific variables for production
TF_VAR_environment=production
TF_VAR_instance_count=3
TF_VAR_disk_size_gb=100
TF_VAR_enable_monitoring=true
`;
  await fs.writeFile(path.join(testProjectDir, 'production', '.env'), productionEnvContent);
});

// Clean up after all tests
afterAll(async () => {
  fs.removeSync(defaultXdgDir);
  // Clean up test files - only remove test-specific files
  try {
    // Only remove test-specific files, not the entire projects directory
    const testProjectDir = path.join(process.cwd(), 'projects', 'test-project');
    if (await fs.pathExists(testProjectDir)) {
      await fs.remove(testProjectDir);
    }
    
    // Remove test .env files from root (only test-specific ones)
    const rootEnvFiles = [
      path.join(process.cwd(), '.env'),
      path.join(process.cwd(), '.env.aws.test'),
      path.join(process.cwd(), '.env.vultr.test')
    ];
    
    for (const envFile of rootEnvFiles) {
      if (await fs.pathExists(envFile)) {
        await fs.remove(envFile);
      }
    }
  } catch (error) {
    console.error('Error cleaning up test files:', error);
  }
});

// Clean up before each test
beforeEach(async () => {
  // Reset mocks
  vi.clearAllMocks();
});

// Clean up after each test
afterEach(async () => {
  // Reset mocks
  vi.clearAllMocks();
}); 