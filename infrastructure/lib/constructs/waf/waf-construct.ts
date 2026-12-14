import * as cdk from 'aws-cdk-lib/core';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';
import { AppConfig, WafConfig, getResourceName } from '../../config';

export interface WafConstructProps {
  config: AppConfig;
  /** WAFv2 scope: 'REGIONAL' for ALB, 'CLOUDFRONT' for CloudFront distributions (must be deployed in us-east-1). */
  scope: 'REGIONAL' | 'CLOUDFRONT';
  /** ALB ARN to associate when scope is 'REGIONAL'. */
  albArn?: string;
}

const DEFAULT_WAF_CONFIG: WafConfig = {
  enabled: true,
  mode: 'BLOCK',
  rateLimitPer5Min: 2000,
  webhookRateLimitPer5Min: 300,
  enableLogging: true,
};

/**
 * WafConstruct — AWS WAFv2 WebACL with managed rule sets, IP allow/block lists,
 * differentiated rate limiting for webhooks and general traffic, and CloudWatch logging.
 */
export class WafConstruct extends Construct {
  public readonly webAcl: wafv2.CfnWebACL;
  public readonly webAclArn: string;

  constructor(scope: Construct, id: string, props: WafConstructProps) {
    super(scope, id);

    const { config, scope: wafScope, albArn } = props;
    const wafConfig: WafConfig = config.waf ?? DEFAULT_WAF_CONFIG;
    const isCountMode = wafConfig.mode === 'COUNT';
    const scopeSuffix = wafScope === 'CLOUDFRONT' ? 'cf' : 'alb';
    const baseName = getResourceName(config, `waf-${scopeSuffix}`);

    const ruleAction: wafv2.CfnWebACL.RuleActionProperty = isCountMode
      ? { count: {} }
      : { block: {} };

    const managedOverrideAction: wafv2.CfnWebACL.OverrideActionProperty = isCountMode
      ? { count: {} }
      : { none: {} };

    const rules: wafv2.CfnWebACL.RuleProperty[] = [];
    let priority = 10;

    // 1. Optional IP Allowlist (highest priority, bypasses rate limiting & managed rules)
    if (wafConfig.ipAllowlist && wafConfig.ipAllowlist.length > 0) {
      const allowIpSet = new wafv2.CfnIPSet(this, 'AllowIpSet', {
        name: `${baseName}-allowlist`,
        scope: wafScope,
        ipAddressVersion: 'IPV4',
        addresses: wafConfig.ipAllowlist,
      });

      rules.push({
        name: 'IpAllowlist',
        priority: priority++,
        action: { allow: {} },
        statement: {
          ipSetReferenceStatement: {
            arn: allowIpSet.attrArn,
          },
        },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: `${baseName}-IpAllowlist`,
          sampledRequestsEnabled: true,
        },
      });
    }

    // 2. Optional IP Blocklist
    if (wafConfig.ipBlocklist && wafConfig.ipBlocklist.length > 0) {
      const blockIpSet = new wafv2.CfnIPSet(this, 'BlockIpSet', {
        name: `${baseName}-blocklist`,
        scope: wafScope,
        ipAddressVersion: 'IPV4',
        addresses: wafConfig.ipBlocklist,
      });

      rules.push({
        name: 'IpBlocklist',
        priority: priority++,
        action: ruleAction,
        statement: {
          ipSetReferenceStatement: {
            arn: blockIpSet.attrArn,
          },
        },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: `${baseName}-IpBlocklist`,
          sampledRequestsEnabled: true,
        },
      });
    }

    // 3. Rate limiting specifically for webhook endpoints (/webhooks/* and /api/webhooks/*)
    if (wafScope === 'REGIONAL') {
      rules.push({
        name: 'WebhookRateLimit',
        priority: priority++,
        action: ruleAction,
        statement: {
          rateBasedStatement: {
            limit: wafConfig.webhookRateLimitPer5Min,
            aggregateKeyType: 'IP',
            scopeDownStatement: {
              orStatement: {
                statements: [
                  {
                    byteMatchStatement: {
                      fieldToMatch: { uriPath: {} },
                      positionalConstraint: 'STARTS_WITH',
                      searchString: '/webhooks/',
                      textTransformations: [{ priority: 0, type: 'LOWERCASE' }],
                    },
                  },
                  {
                    byteMatchStatement: {
                      fieldToMatch: { uriPath: {} },
                      positionalConstraint: 'STARTS_WITH',
                      searchString: '/api/webhooks/',
                      textTransformations: [{ priority: 0, type: 'LOWERCASE' }],
                    },
                  },
                ],
              },
            },
          },
        },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: `${baseName}-WebhookRateLimit`,
          sampledRequestsEnabled: true,
        },
      });
    }

    // 4. General IP-based rate limiting across all external endpoints
    rules.push({
      name: 'GeneralRateLimit',
      priority: priority++,
      action: ruleAction,
      statement: {
        rateBasedStatement: {
          limit: wafConfig.rateLimitPer5Min,
          aggregateKeyType: 'IP',
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `${baseName}-GeneralRateLimit`,
        sampledRequestsEnabled: true,
      },
    });

    // 5. AWS Managed Rules — Amazon IP Reputation List
    rules.push({
      name: 'AWSManagedRulesAmazonIpReputationList',
      priority: priority++,
      overrideAction: managedOverrideAction,
      statement: {
        managedRuleGroupStatement: {
          vendorName: 'AWS',
          name: 'AWSManagedRulesAmazonIpReputationList',
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `${baseName}-IpReputation`,
        sampledRequestsEnabled: true,
      },
    });

    // 6. AWS Managed Rules — Known Bad Inputs
    rules.push({
      name: 'AWSManagedRulesKnownBadInputsRuleSet',
      priority: priority++,
      overrideAction: managedOverrideAction,
      statement: {
        managedRuleGroupStatement: {
          vendorName: 'AWS',
          name: 'AWSManagedRulesKnownBadInputsRuleSet',
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `${baseName}-KnownBadInputs`,
        sampledRequestsEnabled: true,
      },
    });

    // 7. AWS Managed Rules — Common Rule Set (OWASP)
    rules.push({
      name: 'AWSManagedRulesCommonRuleSet',
      priority: priority++,
      overrideAction: managedOverrideAction,
      statement: {
        managedRuleGroupStatement: {
          vendorName: 'AWS',
          name: 'AWSManagedRulesCommonRuleSet',
          // Exclude SizeRestrictions_BODY so large LLM prompts / webhook payloads are not blocked
          ruleActionOverrides: [
            {
              name: 'SizeRestrictions_BODY',
              actionToUse: { count: {} },
            },
          ],
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `${baseName}-CommonRuleSet`,
        sampledRequestsEnabled: true,
      },
    });

    this.webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      name: baseName,
      scope: wafScope,
      defaultAction: { allow: {} },
      rules,
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: baseName,
        sampledRequestsEnabled: true,
      },
    });

    this.webAclArn = this.webAcl.attrArn;

    // Associate with ALB when scope is REGIONAL
    if (wafScope === 'REGIONAL' && albArn) {
      new wafv2.CfnWebACLAssociation(this, 'AlbAssociation', {
        resourceArn: albArn,
        webAclArn: this.webAcl.attrArn,
      });
    }

    // Optional CloudWatch Logs for WAF (log group name MUST start with 'aws-waf-logs-')
    if (wafConfig.enableLogging) {
      const logGroup = new logs.LogGroup(this, 'WafLogGroup', {
        logGroupName: `aws-waf-logs-${baseName}`,
        retention: config.production ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.ONE_WEEK,
        removalPolicy: config.retainDataOnDelete ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      });

      new wafv2.CfnLoggingConfiguration(this, 'WafLogging', {
        resourceArn: this.webAcl.attrArn,
        logDestinationConfigs: [logGroup.logGroupArn],
      });
    }
  }
}
