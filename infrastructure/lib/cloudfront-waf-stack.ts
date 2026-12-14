import * as cdk from 'aws-cdk-lib/core';
import { Construct } from 'constructs';
import { AppConfig } from './config';
import { WafConstruct } from './constructs/waf/waf-construct';

export interface CloudFrontWafStackProps extends cdk.StackProps {
  config: AppConfig;
}

/**
 * CloudFrontWafStack — deploys the CLOUDFRONT-scoped AWS WAFv2 WebACL in us-east-1
 * when the primary PlatformStack is deployed in another region (e.g. us-west-2).
 */
export class CloudFrontWafStack extends cdk.Stack {
  public readonly webAclArn: string;

  constructor(scope: Construct, id: string, props: CloudFrontWafStackProps) {
    super(scope, id, props);

    const waf = new WafConstruct(this, 'CloudFrontWaf', {
      config: props.config,
      scope: 'CLOUDFRONT',
    });

    this.webAclArn = waf.webAclArn;

    new cdk.CfnOutput(this, 'CloudFrontWebAclArn', {
      value: waf.webAclArn,
      description: 'CloudFront WAFv2 WebACL ARN (set as CDK_WAF_CLOUDFRONT_ARN for PlatformStack)',
    });
  }
}
